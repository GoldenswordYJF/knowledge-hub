import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSpaceRole } from "../spaces/space-role";
import { AclService } from "../pages/acl.service";
import { IndexingService } from "../indexing/indexing.service";
import { JobsService } from "../jobs/jobs.service";
import { STORAGE, type StoragePort } from "../storage/storage.port";
import type { AuthUser } from "../common/auth-context";
import { IdempotencyStore } from "./idempotency.store";
import { SettingsService } from "../settings/settings.service";
import { prepareUpload } from "./upload.util";
import { bumpPages, onePageId } from "../common/sync-seq";
import type { CreateUploadDto, UploadFile, UploadResult } from "./dto";

/**
 * M1 上传中转（接口设计 5.5）：multipart 经 API 校验权限/类型/大小后写入对象存储，
 * 以 sha256 内容寻址去重，建立 file 页面 + source 关联 + 摄取任务，再触发索引。
 * 文本类正文直接入库索引；二进制保留任务 queued，交由解析 Worker（后续切片）。
 */
@Injectable()
export class UploadService {
  private readonly log = new Logger(UploadService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly indexing: IndexingService,
    private readonly jobs: JobsService,
    private readonly idem: IdempotencyStore,
    private readonly settings: SettingsService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async upload(
    user: AuthUser,
    file: UploadFile | undefined,
    dto: CreateUploadDto,
    idempotencyKey?: string,
  ): Promise<UploadResult> {
    if (!file?.buffer) throw new BadRequestException("缺少 multipart 字段 file");

    const role = await resolveSpaceRole(this.prisma, user, dto.spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");

    const hit = await this.idem.lookup<UploadResult>(dto.spaceId, idempotencyKey);
    if (hit) return { ...hit, deduped: true };

    // 上限每次现读 system_settings：管理员改完立即对下一次上传生效。
    const limit = await this.settings.uploadLimit();
    const prepared = prepareUpload(file.originalname, file.mimetype, file.buffer, limit.maxBytes);
    // 只有解析器覆盖不到的格式才强制描述：那是一句话检索唯一的入口（F-11）。
    if (!prepared.isText && prepared.parser === "description-only" && !dto.description?.trim()) {
      throw new BadRequestException("该格式暂无解析器，请提供 description 说明内容");
    }
    if (prepared.isText && !prepared.markdown.trim()) {
      throw new BadRequestException("文本文件内容为空");
    }

    if (dto.parentId) {
      const parent = await this.prisma.page.findUnique({ where: { id: dto.parentId } });
      if (!parent || parent.deletedAt || parent.spaceId !== dto.spaceId) {
        throw new NotFoundException("父页面不存在");
      }
      await this.acl.assertCan(user, dto.parentId, "editor");
    }

    let object = await this.prisma.object.findUnique({ where: { sha256: prepared.sha256 } });
    const deduped = !!object;
    if (!object) {
      // 先落盘再登记：避免出现有元数据行却没有字节的情况。
      await this.storage.put(prepared.storageKey, prepared.buffer);
      object = await this.prisma.object.upsert({
        where: { sha256: prepared.sha256 },
        create: {
          id: uuidv7(),
          sha256: prepared.sha256,
          mime: prepared.mime,
          size: BigInt(prepared.size),
          storageKey: prepared.storageKey,
          kind: "source",
          createdBy: user.id,
        },
        update: {},
      });
    }

    const pageId = uuidv7();
    const sourceObject = object;
    await this.prisma.$transaction(async (tx) => {
      await tx.page.create({
        data: {
          id: pageId,
          spaceId: dto.spaceId,
          parentId: dto.parentId ?? null,
          type: "file",
          title: prepared.filename,
          status: "draft",
          content: {
            schema: "file-v1",
            filename: prepared.filename,
            mime: prepared.mime,
            size: prepared.size,
            sha256: prepared.sha256,
            storageKey: prepared.storageKey,
            description: dto.description ?? null,
            parser: prepared.parser,
            parsed: prepared.isText,
            markdown: prepared.markdown,
            blocks: [],
          },
          createdBy: user.id,
          updatedBy: user.id,
        },
      });
      await tx.pageObject.create({ data: { pageId, objectId: sourceObject.id, role: "source" } });
      await bumpPages(tx, dto.spaceId, onePageId(pageId));
    });

    // 任务登记与入队统一走 JobsService：每页一个活跃任务、去重入队，
    // 解析器名写进任务行，Worker 据此选择抽取分支（设计 3.3.4）。
    let jobId = "";
    try {
      jobId = (await this.jobs.enqueuePage(pageId, "upload", { objectId: object.id, parserHint: prepared.parser })).jobId;
    } catch (err) {
      this.log.warn(`入队失败，回退同步索引 page=${pageId}：${String(err)}`);
      if (prepared.isText) {
        try {
          await this.indexing.indexPage(pageId);
          await this.indexing.markJobsReady(pageId);
        } catch (err2) {
          this.log.warn(`同步索引亦失败（任务保持 queued 待重试）page=${pageId}：${String(err2)}`);
        }
      }
    }

    const result: UploadResult = {
      pageId,
      objectId: object.id,
      jobId,
      deduped,
      parsed: prepared.isText,
    };
    await this.idem.remember(dto.spaceId, idempotencyKey, result);
    return result;
  }
}
