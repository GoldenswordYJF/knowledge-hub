import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSpaceRole } from "../spaces/space-role";
import { AclService } from "../pages/acl.service";
import { IndexingService } from "../indexing/indexing.service";
import { JobsService } from "../jobs/jobs.service";
import { SettingsService } from "../settings/settings.service";
import { STORAGE, type StoragePort } from "../storage/storage.port";
import { env } from "../config/env";
import type { AuthUser } from "../common/auth-context";
import { classifyFormat, magicMatches, objectKey } from "./upload.util";
import { bumpPages, onePageId } from "../common/sync-seq";
import type { CompleteUploadDto, InitUploadDto } from "./dto";

const IDEM_SHAPE = /^[A-Za-z0-9._:-]{8,128}$/;

/** complete 租约被清扫回置/他路抢占：置态条件更新命中 0 行，回滚事务不建页（评审 R4#1）。 */
class FencingError extends Error {}
/** sha256/ETag/size 对账失败（评审#7/#8）：422 不建页。 */
class ChecksumError extends Error {
  constructor(message: string, readonly reason = "checksum_mismatch") {
    super(message);
  }
}

export interface CompleteResult {
  pageId: string;
  objectId: string;
  jobId: string;
  deduped: boolean;
  parsed: boolean;
}

/**
 * M2-A A.4 预签名分片直传/续传（契约 04 §5.5）。
 * 状态机 init→completing→completed 为幂等权威，completing_at 作 fencing token；
 * Redis 不参与裁决（关停仍仅建一页）。临时 uuid 键 complete 校验后 copy 到内容寻址键收口，
 * 删临时键一律在 DB 事务提交之后（评审 R4#3）。M1 POST /uploads 中转路不动。
 */
@Injectable()
export class UploadSessionService {
  private readonly log = new Logger(UploadSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly indexing: IndexingService,
    private readonly jobs: JobsService,
    private readonly settings: SettingsService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  // ============ init ============

  async init(user: AuthUser, dto: InitUploadDto, idempotencyKey?: string): Promise<unknown> {
    if (!this.storage.resumable) {
      throw new HttpException(
        { code: "UPLOAD_UNAVAILABLE", message: "当前存储驱动不支持预签名直传，请使用 M1 中转上传" },
        503,
      );
    }
    const role = await resolveSpaceRole(this.prisma, user, dto.spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");

    const limit = await this.settings.uploadLimit();
    if (dto.size > limit.maxBytes) {
      throw new PayloadTooLargeException(`文件超过上限 ${Math.floor(limit.maxBytes / 1024 / 1024)} MB`);
    }
    const cls = classifyFormat(dto.filename, dto.mime);
    if (!cls.isText && cls.parser === "description-only" && !dto.description?.trim()) {
      throw new BadRequestException("该格式暂无解析器，请提供 description 说明内容");
    }
    if (dto.parentId) {
      const parent = await this.prisma.page.findUnique({ where: { id: dto.parentId } });
      if (!parent || parent.deletedAt || parent.spaceId !== dto.spaceId) throw new NotFoundException("父页面不存在");
      await this.acl.assertCan(user, dto.parentId, "editor");
    }

    const partSize = env.upload.partSize;
    const mode: "single" | "multipart" = dto.size <= partSize ? "single" : "multipart";
    const totalParts = mode === "single" ? 1 : Math.ceil(dto.size / partSize);
    const expiresAt = new Date(Date.now() + env.upload.sessionHours * 3600_000);
    const key = idempotencyKey && IDEM_SHAPE.test(idempotencyKey) ? idempotencyKey : null;

    // 同键回查（DB 部分唯一索引为权威，评审 N3）：命中既有 init 会话即返回同一会话。
    if (key) {
      const existing = await this.prisma.uploadSession.findFirst({ where: { userId: user.id, idempotencyKey: key } });
      if (existing) return this.resumeExisting(existing);
    }

    // objectKey 服务端生成（uuid 临时键），禁客户端指定。
    const tempKey = `tmp/${uuidv7()}`;
    let minioUploadId: string | null = null;
    if (mode === "multipart") minioUploadId = (await this.storage.createMultipart(tempKey)).uploadId;

    let session;
    try {
      session = await this.prisma.$transaction(async (tx) => {
        const s = await tx.uploadSession.create({
          data: {
            id: uuidv7(),
            userId: user.id,
            spaceId: dto.spaceId,
            parentId: dto.parentId ?? null,
            filename: cls.filename,
            mime: cls.mime,
            size: BigInt(dto.size),
            sha256: dto.sha256,
            description: dto.description ?? null,
            mode,
            objectKey: tempKey,
            partSize: mode === "single" ? dto.size : partSize,
            totalParts,
            minioUploadId,
            status: "init",
            expiresAt,
            idempotencyKey: key,
          },
        });
        await tx.uploadPart.createMany({
          data: Array.from({ length: totalParts }, (_, i) => ({ sessionId: s.id, partNumber: i + 1, status: "pending" })),
        });
        return s;
      });
    } catch (err) {
      // 并发同键撞索引：回收本次临时 multipart，回查返回既有会话（仅 1 会话）。
      if (minioUploadId) await this.storage.abortMultipart(tempKey, minioUploadId).catch(() => undefined);
      if ((err as { code?: string }).code === "P2002" && key) {
        const existing = await this.prisma.uploadSession.findFirst({ where: { userId: user.id, idempotencyKey: key } });
        if (existing) return this.resumeExisting(existing);
      }
      throw err;
    }
    return this.sessionResponse(session);
  }

  /** 同键命中既有会话：init 重签 URL 返回同一 uploadId；终态映射到对应口径。 */
  private async resumeExisting(s: { id: string; status: string; expiresAt: Date; pageId: string | null }): Promise<unknown> {
    if (s.status === "init" && s.expiresAt > new Date()) {
      const full = await this.prisma.uploadSession.findUnique({ where: { id: s.id } });
      return this.sessionResponse(full!);
    }
    if (s.status === "completed") return { uploadId: s.id, status: "completed", pageId: s.pageId };
    if (s.status === "completing") throw this.inProgress();
    throw this.expired();
  }

  private sessionResponse(s: {
    id: string; mode: string; objectKey: string; partSize: number; totalParts: number;
    minioUploadId: string | null; expiresAt: Date;
  }): unknown {
    const sec = env.upload.presignExpiresSec;
    const urlExpiresAt = new Date(Date.now() + sec * 1000);
    const parts = Array.from({ length: s.totalParts }, (_, i) => {
      const n = i + 1;
      const url = s.mode === "single"
        ? this.storage.presignPut(s.objectKey, sec)
        : this.storage.presignPut(s.objectKey, sec, { uploadId: s.minioUploadId!, partNumber: n });
      return { partNumber: n, presignedUrl: url, expiresAt: urlExpiresAt };
    });
    return {
      uploadId: s.id, mode: s.mode, objectKey: s.objectKey, partSize: s.partSize,
      totalParts: s.totalParts, parts, expiresAt: s.expiresAt,
    };
  }

  // ============ sign ============

  async sign(user: AuthUser, uploadId: string, partNumber: number): Promise<unknown> {
    const s = await this.owned(uploadId, user);
    this.assertActive(s);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > s.totalParts) {
      throw new BadRequestException(`分片号须在 1..${s.totalParts}`);
    }
    await this.reconcileParts(s);
    const part = await this.prisma.uploadPart.findUnique({
      where: { sessionId_partNumber: { sessionId: uploadId, partNumber } },
    });
    if (part?.status === "confirmed") {
      throw new HttpException({ code: "CONFLICT", message: "该分片已确认", details: { reason: "part_confirmed" } }, 409);
    }
    const sec = env.upload.presignExpiresSec;
    const url = s.mode === "single"
      ? this.storage.presignPut(s.objectKey, sec)
      : this.storage.presignPut(s.objectKey, sec, { uploadId: s.minioUploadId!, partNumber });
    return { partNumber, presignedUrl: url, expiresAt: new Date(Date.now() + sec * 1000) };
  }

  // ============ GET 会话 ============

  async get(user: AuthUser, uploadId: string): Promise<unknown> {
    const s = await this.owned(uploadId, user);
    if (s.status === "expired" || s.status === "aborted") throw this.expired();
    if (s.status === "init" && s.expiresAt <= new Date()) throw this.expired();
    await this.reconcileParts(s);
    const parts = await this.prisma.uploadPart.findMany({ where: { sessionId: uploadId }, orderBy: { partNumber: "asc" } });
    return {
      uploadId: s.id, mode: s.mode, objectKey: s.objectKey, status: s.status,
      partSize: s.partSize, totalParts: s.totalParts, expiresAt: s.expiresAt, pageId: s.pageId,
      parts: parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag, status: p.status, confirmedAt: p.confirmedAt })),
    };
  }

  /**
   * 分片直传不经 API，PUT 落 S3 后服务端无从感知；续传依据只能向 S3 listParts 对账。
   * GET 时把已上传分片标 confirmed + ETag（sign 据此拒绝重签已确认片）。存储不可用则保留 DB 现状。
   */
  private async reconcileParts(s: { id: string; mode: string; objectKey: string; minioUploadId: string | null; status: string }): Promise<void> {
    if (s.mode !== "multipart" || !s.minioUploadId || s.status === "completed") return;
    let listed: { partNumber: number; etag: string }[];
    try {
      listed = await this.storage.listParts(s.objectKey, s.minioUploadId);
    } catch {
      return;
    }
    for (const p of listed) {
      await this.prisma.uploadPart.updateMany({
        where: { sessionId: s.id, partNumber: p.partNumber, status: "pending" },
        data: { status: "confirmed", etag: p.etag, confirmedAt: new Date() },
      });
    }
  }

  // ============ complete（状态机 + fencing） ============

  async complete(user: AuthUser, uploadId: string, dto: CompleteUploadDto): Promise<CompleteResult> {
    const s = await this.owned(uploadId, user);
    const role = await resolveSpaceRole(this.prisma, user, s.spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");

    // 1. 条件更新抢占 + 租约（记住 completing_at 作 fencing token）。
    const lease = new Date();
    const claimed = await this.prisma.$executeRaw`
      UPDATE upload_sessions SET status = 'completing', completing_at = ${lease}, updated_at = now()
       WHERE id = ${uploadId}::uuid AND status = 'init' AND expires_at > now()`;
    if (claimed === 0) {
      const cur = await this.prisma.uploadSession.findUnique({ where: { id: uploadId } });
      if (cur?.status === "completed" && cur.pageId) return this.completeResult(cur.pageId);
      if (cur?.status === "completing") throw this.inProgress();
      throw this.expired();
    }

    try {
      // 2. 分片对账（listParts 权威，不信客户端自报）+ 合并。
      if (s.mode === "multipart") {
        const listed = await this.storage.listParts(s.objectKey, s.minioUploadId!);
        if (listed.length !== s.totalParts) throw new ChecksumError(`分片数 ${listed.length} ≠ ${s.totalParts}`, "part_count");
        const nums = listed.map((p) => p.partNumber).sort((a, b) => a - b);
        const want = Array.from({ length: s.totalParts }, (_, i) => i + 1);
        if (nums.join(",") !== want.join(",")) throw new ChecksumError("分片号不连续", "part_number");
        const totalSize = listed.reduce((a, p) => a + p.size, 0);
        if (totalSize !== Number(s.size)) throw new ChecksumError(`分片总字节 ${totalSize} ≠ ${s.size}`, "size");
        if (dto.parts) {
          const byNum = new Map(listed.map((p) => [p.partNumber, p.etag]));
          for (const cp of dto.parts) {
            const actual = byNum.get(cp.partNumber);
            if (!actual || actual !== cp.etag.replace(/^"|"$/g, "")) {
              throw new ChecksumError(`分片 ${cp.partNumber} ETag 不符`, "etag");
            }
          }
        }
        await this.storage.completeMultipart(s.objectKey, s.minioUploadId!, listed.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
      }

      // 3. 流式 sha256 复核 + 实际类型判定（评审#8）。
      const { size } = await this.storage.stat(s.objectKey);
      if (size !== Number(s.size)) throw new ChecksumError(`对象字节 ${size} ≠ ${s.size}`, "size");
      const actualSha = await this.streamSha256(s.objectKey);
      if (actualSha !== s.sha256) throw new ChecksumError("对象 sha256 与申报不符", "sha256");
      if (dto.sha256 !== s.sha256) throw new ChecksumError("complete 申报 sha256 与会话不符", "sha256");
      const head = await this.readHead(s.objectKey, 64);
      if (!magicMatches(s.mime, head)) throw new ChecksumError("实际类型与申报 mime 不符", "mime_mismatch");

      // 4. 内容寻址收口：copy 临时键 → sha256 键（幂等）；命中已有对象则复用不 copy（评审#1）。
      const targetKey = objectKey(s.sha256, s.filename);
      let object = await this.prisma.object.findUnique({ where: { sha256: s.sha256 } });
      const deduped = !!object;
      if (!object) await this.storage.copy(s.objectKey, targetKey);

      const cls = classifyFormat(s.filename, s.mime);
      const markdown = cls.isText ? (await this.storage.get(targetKey)).toString("utf8").replace(/^﻿/, "") : "";
      const pageId = uuidv7();
      let objectId = "";
      let jobId = "";

      // 5. 建对象/页/任务行 + 置 completed 同一事务，置态为条件更新（fencing，评审 N7/F1/R4#1）。
      await this.prisma.$transaction(async (tx) => {
        if (!object) {
          object = await tx.object.upsert({
            where: { sha256: s.sha256 },
            create: { id: uuidv7(), sha256: s.sha256, mime: cls.mime, size: BigInt(size), storageKey: targetKey, kind: "source", createdBy: user.id },
            update: {},
          });
        }
        objectId = object.id;
        await tx.page.create({
          data: {
            id: pageId, spaceId: s.spaceId, parentId: s.parentId, type: "file", title: s.filename, status: "draft",
            content: {
              schema: "file-v1", filename: s.filename, mime: cls.mime, size, sha256: s.sha256, storageKey: targetKey,
              description: s.description, parser: cls.parser, parsed: cls.isText, markdown, blocks: [],
            },
            createdBy: user.id, updatedBy: user.id,
          },
        });
        await tx.pageObject.create({ data: { pageId, objectId, role: "source" } });
        const job = await tx.ingestionJob.create({ data: { id: uuidv7(), pageId, objectId, kind: "upload", status: "queued", parser: cls.parser } });
        jobId = job.id;
        await bumpPages(tx, s.spaceId, onePageId(pageId));
        const n = await tx.$executeRaw`
          UPDATE upload_sessions SET status = 'completed', page_id = ${pageId}::uuid, updated_at = now()
           WHERE id = ${uploadId}::uuid AND status = 'completing' AND completing_at = ${lease}`;
        if (n === 0) throw new FencingError("租约已失效，回滚不建页");
      });

      // 6. 提交后入队（复用事务内任务行）+ 删临时键（一律事务后，评审 R4#3）。
      try {
        await this.jobs.enqueuePage(pageId, "upload", { objectId, parserHint: cls.parser });
      } catch (err) {
        this.log.warn(`入队失败，回退同步索引 page=${pageId}：${String(err)}`);
        if (cls.isText) {
          try {
            await this.indexing.indexPage(pageId);
            await this.indexing.markJobsReady(pageId);
          } catch (err2) {
            this.log.warn(`同步索引亦失败（任务保持 queued 待重试）page=${pageId}：${String(err2)}`);
          }
        }
      }
      await this.storage.remove(s.objectKey).catch((err) => this.log.warn(`临时键删除失败 ${s.objectKey}：${String(err)}`));
      return { pageId, objectId, jobId, deduped, parsed: cls.isText };
    } catch (err) {
      // 条件回置 init（不覆盖他路状态）；删临时键残留由清扫收。
      await this.prisma.$executeRaw`
        UPDATE upload_sessions SET status = 'init', completing_at = NULL, updated_at = now()
         WHERE id = ${uploadId}::uuid AND status = 'completing' AND completing_at = ${lease}`.catch(() => undefined);
      if (err instanceof FencingError) {
        throw new HttpException({ code: "CONFLICT", message: "上传完成租约已失效，请重试", details: { reason: "upload_in_progress" } }, 409);
      }
      if (err instanceof ChecksumError) {
        throw new HttpException({ code: "UPLOAD_CHECKSUM_MISMATCH", message: err.message, details: { reason: err.reason } }, 422);
      }
      throw err;
    }
  }

  private async completeResult(pageId: string): Promise<CompleteResult> {
    const link = await this.prisma.pageObject.findFirst({ where: { pageId, role: "source" } });
    const job = await this.prisma.ingestionJob.findFirst({ where: { pageId }, orderBy: { createdAt: "desc" } });
    const page = await this.prisma.page.findUnique({ where: { id: pageId }, select: { content: true } });
    const parsed = !!(page?.content as { parsed?: boolean } | null)?.parsed;
    return { pageId, objectId: link?.objectId ?? "", jobId: job?.id ?? "", deduped: true, parsed };
  }

  // ============ DELETE 中止 ============

  async abort(user: AuthUser, uploadId: string): Promise<void> {
    const s = await this.owned(uploadId, user);
    if (s.status === "completed") {
      // 不删已建页；仅收残留临时键。
      await this.storage.remove(s.objectKey).catch(() => undefined);
      return;
    }
    await this.prisma.$executeRaw`
      UPDATE upload_sessions SET status = 'aborted', updated_at = now()
       WHERE id = ${uploadId}::uuid AND status IN ('init','completing')`;
    if (s.mode === "multipart" && s.minioUploadId) {
      await this.storage.abortMultipart(s.objectKey, s.minioUploadId).catch(() => undefined);
    }
    await this.storage.remove(s.objectKey).catch(() => undefined);
  }

  // ============ 定时清扫（worker） ============

  async sweep(): Promise<{ expired: number; completingReset: number; tempCleaned: number }> {
    const now = new Date();
    const leaseCutoff = new Date(Date.now() - env.upload.completingLeaseMs);
    let expired = 0;
    let completingReset = 0;
    let tempCleaned = 0;

    // 过期 init 会话：abortMultipart + 删临时对象 + 置 expired（条件 WHERE status='init'，评审 R5）。
    const exp = await this.prisma.uploadSession.findMany({
      where: { status: "init", expiresAt: { lt: now } },
      select: { id: true, objectKey: true, mode: true, minioUploadId: true },
    });
    for (const s of exp) {
      const n = await this.prisma.$executeRaw`
        UPDATE upload_sessions SET status = 'expired', updated_at = now() WHERE id = ${s.id}::uuid AND status = 'init'`;
      if (n > 0) {
        expired += 1;
        if (s.mode === "multipart" && s.minioUploadId) await this.storage.abortMultipart(s.objectKey, s.minioUploadId).catch(() => undefined);
        await this.storage.remove(s.objectKey).catch(() => undefined);
      }
    }

    // completing 超时回置（阈值 > complete 最长耗时）；fencing 保证即便误回置在途路也不双建页（评审#18）。
    const stuck = await this.prisma.uploadSession.findMany({
      where: { status: "completing", completingAt: { lt: leaseCutoff } },
      select: { id: true },
    });
    for (const s of stuck) {
      completingReset += await this.prisma.$executeRaw`
        UPDATE upload_sessions SET status = 'init', completing_at = NULL, updated_at = now()
         WHERE id = ${s.id}::uuid AND status = 'completing' AND completing_at < ${leaseCutoff}`;
    }

    // 近期终态会话残留临时键删除（complete 提交后删键前崩的缝）；按 updatedAt 限定扫描窗口。
    const residual = await this.prisma.uploadSession.findMany({
      where: { status: { in: ["completed", "aborted", "expired"] }, updatedAt: { gt: new Date(Date.now() - env.upload.sessionHours * 3600_000) } },
      select: { objectKey: true },
    });
    for (const s of residual) {
      await this.storage.remove(s.objectKey).catch(() => undefined);
      tempCleaned += 1;
    }
    if (expired || completingReset || tempCleaned) {
      this.log.log(JSON.stringify({ event: "upload.sweep", expired, completingReset, tempCleaned }));
    }
    return { expired, completingReset, tempCleaned };
  }

  // ============ 内部工具 ============

  private async owned(uploadId: string, user: AuthUser) {
    const s = await this.prisma.uploadSession.findUnique({ where: { id: uploadId } });
    if (!s || s.userId !== user.id) throw new NotFoundException("上传会话不存在或无权限");
    return s;
  }

  private assertActive(s: { status: string; expiresAt: Date }): void {
    if (s.status === "expired" || s.status === "aborted") throw this.expired();
    if (s.status === "init" && s.expiresAt <= new Date()) throw this.expired();
    if (s.status === "completed") {
      throw new HttpException({ code: "CONFLICT", message: "上传已完成", details: { reason: "already_completed" } }, 409);
    }
    if (s.status === "completing") throw this.inProgress();
  }

  private expired(): HttpException {
    return new HttpException({ code: "UPLOAD_EXPIRED", message: "上传会话已过期，请重新初始化" }, 410);
  }

  private inProgress(): HttpException {
    return new HttpException({ code: "CONFLICT", message: "上传正在完成中，请稍后重试", details: { reason: "upload_in_progress" } }, 409);
  }

  private async streamSha256(key: string): Promise<string> {
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256");
    const stream = await this.storage.getStream(key);
    for await (const chunk of stream) hash.update(chunk as Buffer);
    return hash.digest("hex");
  }

  private async readHead(key: string, n: number): Promise<Buffer> {
    const stream = await this.storage.getStream(key, { start: 0, end: n - 1 });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
}