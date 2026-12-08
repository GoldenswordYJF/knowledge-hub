import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { MANUAL_OCR_PARSER, uuidv7 } from "@kh/shared";
import { MANUAL_OCR_FORMATS, ParserService } from "../parser/parser.service";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSpaceRole } from "../spaces/space-role";
import { IngestProducer } from "../queue/ingest.producer";
import { clampLimit, decodeCursor, encodeCursor, envelope, filtersHash } from "../common/cursor";
import type { AuthUser } from "../common/auth-context";
import { JOB_ACTIVE_STATUS, type ListJobsDto, type RebuildIndexDto } from "./dto";

const JOB_SELECT = {
  id: true,
  pageId: true,
  objectId: true,
  kind: true,
  status: true,
  parser: true,
  attempts: true,
  errorCode: true,
  errorMessage: true,
  createdAt: true,
  finishedAt: true,
  page: { select: { title: true, spaceId: true } },
} as const;

/**
 * 摄取/重建任务的建单与查询（设计 5.5）：每页只保留一个活跃任务，
 * 重复触发复用既有行，避免唯一索引冲突与重复入队。
 */
@Injectable()
export class JobsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly producer: IngestProducer,
  ) {}

  /** 为页面登记（或复用）一个活跃任务并入队，返回任务 id 与是否复用。 */
  async enqueuePage(
    pageId: string,
    kind: "note" | "upload" | "rebuild" | "clip" | "crawl",
    options?: { embedModel?: string; objectId?: string | null; parserHint?: string },
  ): Promise<{ jobId: string; reused: boolean }> {
    const page = await this.prisma.page.findUnique({ where: { id: pageId }, select: { id: true, deletedAt: true } });
    if (!page || page.deletedAt) throw new NotFoundException("页面不存在");

    const existing = await this.prisma.ingestionJob.findFirst({
      where: { pageId, status: { in: [...JOB_ACTIVE_STATUS] } },
      select: { id: true, attempts: true, status: true, parser: true },
    });
    let jobId: string;
    let attempt = 0;
    if (existing) {
      jobId = existing.id;
      attempt = existing.attempts;
      if (options?.parserHint) {
        // 人工识别只改写还没开工的行。已经 claim 的行由在跑的 Worker 收口，
        // 把它拉回 queued 会让重复投递撞上 ready 状态被 skip —— 出现"没识别却 ready"。
        const rows = await this.prisma.$queryRaw<{ id: string }[]>`
          UPDATE ingestion_jobs
             SET status = 'queued', kind = ${kind}, parser = ${options.parserHint},
                 error_code = NULL, error_message = NULL, updated_at = now()
           WHERE id = ${jobId}::uuid AND status = 'queued'
          RETURNING id`;
        if (!rows.length) {
          throw new ConflictException(`该页已有进行中的任务（${existing.status}），请等它结束后再识别`);
        }
      } else {
        // 普通重建/编辑不该继承人工识别标记，否则一次"重建索引"会悄悄背上 OCR 开销。
        await this.prisma.ingestionJob.update({
          where: { id: jobId },
          data: {
            status: "queued",
            kind,
            errorCode: null,
            errorMessage: null,
            ...(existing.parser === MANUAL_OCR_PARSER ? { parser: null } : {}),
            updatedAt: new Date(),
          },
        });
      }
    } else {
      jobId = uuidv7();
      try {
        await this.prisma.ingestionJob.create({
          data: {
            id: jobId,
            pageId,
            objectId: options?.objectId ?? null,
            kind,
            status: "queued",
            parser: options?.parserHint ?? null,
          },
        });
      } catch (e) {
        // 唯一索引 ingestion_jobs_active_page_idx 兜住并发建单（同一页第二条活跃行）。
        if (options?.parserHint && (e as { code?: string }).code === "P2002") {
          throw new ConflictException("该页已有进行中的任务，请稍后再试");
        }
        throw e;
      }
    }
    await this.producer.enqueue({
      pageId,
      jobId,
      kind,
      objectId: options?.objectId ?? null,
      parserHint: options?.parserHint,
      embedModel: options?.embedModel,
      attempt,
    });
    return { jobId, reused: !!existing };
  }

  /**
   * 原子领取任务：同一 jobId 只会被一个 Worker _claim_（READ COMMITTED 下并发
   * 只有一个 UPDATE 命中 status='queued'），因此锁恢复造成的重复投递不会重复解析。
   * 返回 null 表示任务已完成/失败/取消，或已被他人领取。
   */
  async claim(
    jobId: string,
  ): Promise<{ pageId: string; kind: string; objectId: string | null; parser: string | null } | null> {
    const rows = await this.prisma.$queryRaw<{ page_id: string; kind: string; object_id: string | null; parser: string | null }[]>`
      UPDATE ingestion_jobs
         SET status = 'parsing', attempts = attempts + 1,
             started_at = COALESCE(started_at, now()), updated_at = now()
       WHERE id = ${jobId}::uuid AND status = 'queued'
      RETURNING page_id, kind, object_id, parser`;
    const r = rows[0];
    return r ? { pageId: r.page_id, kind: r.kind, objectId: r.object_id, parser: r.parser } : null;
  }

  /** 阶段推进：只在本行仍是给定前态时改写，避免覆盖并发置入的 cancelled/paused。 */
  async markStage(jobId: string, status: "chunking" | "indexing", from: "parsing"): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE ingestion_jobs SET status = ${status}, updated_at = now()
       WHERE id = ${jobId}::uuid AND status = ${from}`;
  }

  /** 可重试失败：把行交回 queued，让 BullMQ 的下一次退避尝试能够领取。 */
  async releaseForRetry(jobId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE ingestion_jobs SET status = 'queued', updated_at = now()
       WHERE id = ${jobId}::uuid AND status IN ('parsing','chunking','indexing')`;
  }

  /**
   * 给已 ready 的任务补一句结论（人工识别"没有新正文/结果为空但保留原文"）。
   * 只写 `error_message`：`error_code` 是设计 3.3.12 的异常码枚举，"没变化"不是异常。
   * 仍走完整的索引路径，所以任务不会停在 parsing 等 15 分钟孤儿回收。
   */
  async annotateJob(jobId: string, message: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE ingestion_jobs SET error_message = ${message}, updated_at = now()
       WHERE id = ${jobId}::uuid AND status = 'ready'`;
  }

  async rebuild(
    user: AuthUser,
    dto: RebuildIndexDto,
  ): Promise<{ pages: number; embedModel: string; jobId?: string; reused?: boolean }> {
    if (dto.forceOcr === "ocr") return this.forceOcr(user, dto);
    if (dto.scope === "all") {
      if (!user.isSystemAdmin) throw new ForbiddenException("全量重建需要系统管理员");
    } else if (dto.scope === "space") {
      if (!dto.spaceId) throw new BadRequestException("scope=space 需要 spaceId");
      await this.assertSpaceAdmin(user, dto.spaceId);
    } else {
      if (!dto.pageId) throw new BadRequestException("scope=page 需要 pageId");
      await this.assertPageSpaceAdmin(user, dto.pageId);
    }

    const where =
      dto.scope === "all"
        ? { deletedAt: null }
        : dto.scope === "space"
          ? { deletedAt: null, spaceId: dto.spaceId }
          : { deletedAt: null, id: dto.pageId };
    const rows = await this.prisma.page.findMany({ where, select: { id: true } });

    for (const row of rows) await this.enqueuePage(row.id, "rebuild", { embedModel: dto.embedModel });
    return { pages: rows.length, embedModel: dto.embedModel ?? "" };
  }

  /**
   * 人工识别（图片/PDF 查看页的「识别文字」）：范围、格式、识别环境全在入队前挡，
   * 因为这条腿要起 OCR 子进程，一个注定失败的请求不该进队列去搅动健康任务的状态。
   */
  private async forceOcr(user: AuthUser, dto: RebuildIndexDto) {
    if (dto.scope !== "page" || !dto.pageId) throw new BadRequestException("人工识别仅支持单页（scope=page）");
    const page = await this.prisma.page.findUnique({
      where: { id: dto.pageId },
      select: { id: true, deletedAt: true, spaceId: true, content: true },
    });
    if (!page || page.deletedAt) throw new NotFoundException("页面不存在");
    await this.assertSpaceAdmin(user, page.spaceId);
    const c = (page.content ?? {}) as { schema?: string; storageKey?: string; mime?: string; filename?: string };
    if (c.schema !== "file-v1" || !c.storageKey) throw new BadRequestException("该页没有可识别的原文件");
    const format = ParserService.formatOf(c.mime ?? "", c.filename ?? "");
    if (!MANUAL_OCR_FORMATS.has(format)) {
      throw new BadRequestException(`人工识别仅支持图片/PDF，当前格式：${format || "未知"}`);
    }
    if (!ParserService.ocrAvailable()) throw new BadRequestException("识别环境不可用（KH_OCR=0 或缺少 .venv-ocr）");
    const r = await this.enqueuePage(page.id, "rebuild", {
      embedModel: dto.embedModel,
      parserHint: MANUAL_OCR_PARSER,
    });
    return { pages: 1, embedModel: dto.embedModel ?? "", jobId: r.jobId, reused: r.reused };
  }

  /** 任务列表：系统管理员看全量，其余只看自己所属空间。签名游标 keyset（createdAt,id desc）。 */
  async list(user: AuthUser, dto: ListJobsDto) {
    const limit = clampLimit(dto.limit);
    const f = filtersHash({ status: dto.status ?? null, pageId: dto.pageId ?? null });
    const expect = { u: user.id, f, s: "jobs", d: "desc" } as const;
    const k = dto.cursor ? decodeCursor(dto.cursor, expect, ["createdAt", "id"]) : null;
    const where: Record<string, unknown> = {};
    if (dto.status) where.status = dto.status;
    if (dto.pageId) where.pageId = dto.pageId;
    if (!user.isSystemAdmin) {
      where.page = { space: { members: { some: { userId: user.id } } } };
    }
    if (k) {
      const at = new Date(String(k.createdAt));
      if (Number.isNaN(at.getTime())) {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "游标无效或已失效" });
      }
      where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: String(k.id) } }];
    }
    const rows = await this.prisma.ingestionJob.findMany({
      where,
      select: JOB_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    return envelope(rows, limit, (last) =>
      encodeCursor({ ...expect, k: { createdAt: last.createdAt.toISOString(), id: last.id } }),
    );
  }

  async detail(user: AuthUser, jobId: string) {
    const job = await this.prisma.ingestionJob.findUnique({
      where: { id: jobId },
      select: { ...JOB_SELECT, page: { select: { spaceId: true, title: true, indexVersion: true } } },
    });
    if (!job) throw new NotFoundException("任务不存在");
    await this.assertSpaceVisible(user, job.page.spaceId);
    return job;
  }

  async retry(user: AuthUser, jobId: string): Promise<{ jobId: string }> {
    const job = await this.prisma.ingestionJob.findUnique({
      where: { id: jobId },
      select: { id: true, status: true, kind: true, parser: true, pageId: true, page: { select: { spaceId: true } } },
    });
    if (!job) throw new NotFoundException("任务不存在");
    await this.assertSpaceEditor(user, job.page.spaceId);
    if ((JOB_ACTIVE_STATUS as readonly string[]).includes(job.status)) {
      throw new BadRequestException("任务仍在进行中，无需重试");
    }
    // 旧任务保留为历史，重试登记新的活跃任务（沿用每页唯一活跃任务的约束）。
    // 人工识别的失败任务重试要继续走 OCR，否则扫描页会"重试成功但还是没正文"。
    const again = await this.enqueuePage(job.pageId, job.kind as "note" | "upload" | "rebuild", {
      parserHint: job.parser === MANUAL_OCR_PARSER ? MANUAL_OCR_PARSER : undefined,
    });
    return { jobId: again.jobId };
  }

  /** 取消仅对未开工的任务生效：Worker 处理前会核对状态并跳过。 */
  async cancel(user: AuthUser, jobId: string): Promise<{ jobId: string; status: string }> {
    const job = await this.prisma.ingestionJob.findUnique({
      where: { id: jobId },
      select: { id: true, status: true, page: { select: { spaceId: true } } },
    });
    if (!job) throw new NotFoundException("任务不存在");
    await this.assertSpaceEditor(user, job.page.spaceId);
    if (job.status !== "queued" && job.status !== "paused") {
      throw new BadRequestException(`当前状态 ${job.status} 不可取消`);
    }
    // 前态守卫：上面的读和写之间 Worker 可能已 claim，无条件改写会把正在跑的任务
    // 打成 cancelled，留下一个永远无人收口的 parsing 行。
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE ingestion_jobs SET status = 'cancelled', updated_at = now()
       WHERE id = ${jobId}::uuid AND status IN ('queued','paused')
      RETURNING id`;
    if (!rows.length) throw new BadRequestException("任务状态已变化，未取消");
    return { jobId, status: "cancelled" };
  }

  private async assertSpaceAdmin(user: AuthUser, spaceId: string): Promise<void> {
    const role = await resolveSpaceRole(this.prisma, user, spaceId);
    if (role !== "admin") throw new ForbiddenException("需要空间管理员权限");
  }

  private async assertSpaceEditor(user: AuthUser, spaceId: string): Promise<void> {
    const role = await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
  }

  private async assertSpaceVisible(user: AuthUser, spaceId: string): Promise<void> {
    const role = await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role) throw new ForbiddenException("无权查看该空间任务");
  }

  private async assertPageSpaceAdmin(user: AuthUser, pageId: string): Promise<void> {
    const page = await this.prisma.page.findUnique({ where: { id: pageId }, select: { spaceId: true } });
    if (!page) throw new NotFoundException("页面不存在");
    await this.assertSpaceAdmin(user, page.spaceId);
  }
}
