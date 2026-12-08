import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSpaceRole } from "../spaces/space-role";
import type { AuthUser } from "../common/auth-context";
import { AclService } from "./acl.service";
import { bumpPages, onePageId } from "../common/sync-seq";
import { IndexingService } from "../indexing/indexing.service";
import { JobsService } from "../jobs/jobs.service";
import type {
  CreatePageDto,
  PatchPageDto,
  SaveContentDto,
  SetAclDto,
} from "./dto";

@Injectable()
export class PagesService {
  private readonly log = new Logger(PagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly indexing: IndexingService,
    private readonly jobs: JobsService,
  ) {}

  /**
   * 内容变更后触发索引：优先入队交由后台 Worker 异步处理；
   * 若队列不可用（Redis 故障）则回退到当前进程内同步索引，保证可用性。
   * 任一失败都不阻断写入，由 Worker 的重试/对账补偿。
   */
  private async safeIndex(pageId: string): Promise<void> {
    try {
      await this.jobs.enqueuePage(pageId, "note");
    } catch (err) {
      this.log.warn(`入队失败，回退同步索引 page=${pageId}: ${String(err)}`);
      try {
        await this.indexing.indexPage(pageId);
        await this.indexing.markJobsReady(pageId);
      } catch (err2) {
        this.log.warn(`同步索引亦失败（稍后重试）page=${pageId}: ${String(err2)}`);
      }
    }
  }

  async create(user: AuthUser, dto: CreatePageDto) {
    const role = await resolveSpaceRole(this.prisma, user, dto.spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
    if (dto.parentId) {
      const parent = await this.prisma.page.findUnique({ where: { id: dto.parentId } });
      if (!parent || parent.deletedAt || parent.spaceId !== dto.spaceId) {
        throw new NotFoundException("父页面不存在");
      }
      await this.acl.assertCan(user, dto.parentId, "editor");
    }
    const markdown = dto.content?.markdown ?? "";
    const created = await this.prisma.$transaction(async (tx) => {
      const page = await tx.page.create({
        data: {
          id: uuidv7(),
          spaceId: dto.spaceId,
          parentId: dto.parentId ?? null,
          type: dto.type ?? "note",
          title: dto.title,
          status: "draft",
          slug: await this.uniqueSlug(dto.spaceId, dto.slug),
          content: { schema: "markdown-v1", markdown, blocks: this.projectBlocks(markdown) },
          createdBy: user.id,
          updatedBy: user.id,
        },
        select: { id: true, spaceId: true, parentId: true, type: true, title: true, slug: true, revision: true },
      });
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason)
        SELECT id, space_id, revision, index_version, encode(sha256(convert_to(content::text, 'UTF8')), 'hex'), 'edited'
          FROM pages WHERE id = ${page.id}::uuid`;
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${dto.spaceId}::uuid`;
      await bumpPages(tx, dto.spaceId, onePageId(page.id));
      return page;
    });
    await this.safeIndex(created.id);
    return created;
  }

  private async uniqueSlug(spaceId: string, desired?: string): Promise<string | null> {
    if (!desired) return null;
    const hit = await this.prisma.page.findFirst({
      where: { spaceId, slug: desired, deletedAt: null },
      select: { id: true },
    });
    if (hit) throw new ConflictException("该空间下 slug 已存在");
    return desired;
  }

  private projectBlocks(md: string) {
    // 轻量块投影（标题/段落）；正式分块与索引在 M1-B 解析 Worker 完成。
    return md
      .split(/\n{2,}/)
      .map((b) => b.trim())
      .filter(Boolean)
      .map((text, i) => ({
        id: `b${i}`,
        type: text.startsWith("#") ? "heading" : "paragraph",
        text,
      }));
  }

  async get(user: AuthUser, pageId: string) {
    const level = await this.acl.effectiveLevel(user, pageId);
    if (level === "none") throw new NotFoundException("页面不存在或无权限");
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page) throw new NotFoundException();
    const links = await this.prisma.pageObject.findMany({
      where: { pageId },
      select: { role: true, object: { select: { id: true, mime: true, size: true } } },
    });
    return {
      ...page,
      myLevel: level,
      objects: links.map((l) => ({ role: l.role, id: l.object.id, mime: l.object.mime, size: l.object.size })),
    };
  }

  /** 回收站内容预览：只读返回已删页面（含正文与对象），不写缓存、不触发索引。 */
  async getTrashed(user: AuthUser, pageId: string) {
    const level = await this.acl.trashReadLevel(user, pageId);
    if (!level) throw new NotFoundException("页面不在回收站或无权限");
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page || !page.deletedAt) throw new NotFoundException("页面不在回收站");
    const links = await this.prisma.pageObject.findMany({
      where: { pageId },
      select: { role: true, object: { select: { id: true, mime: true, size: true } } },
    });
    return {
      ...page,
      myLevel: "viewer" as const,
      objects: links.map((l) => ({ role: l.role, id: l.object.id, mime: l.object.mime, size: l.object.size })),
    };
  }

  async saveContent(user: AuthUser, pageId: string, dto: SaveContentDto, ifMatch?: string) {
    await this.acl.assertCan(user, pageId, "editor");
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page) throw new NotFoundException();
    // 文件页正文由解析 Worker 写入：整体改写 content 会丢掉 storageKey/parsed 等抽取契约。
    if (page.type === "file") throw new ConflictException("文件页正文由解析 Worker 写入，请重新上传原文件");
    // 剪藏页与快照绑定（来源/抓取时间），改正文会让页面与快照对不上，故只读。
    if (page.type === "webclip") throw new ConflictException("网页剪藏页为清洗后的只读快照，不能直接编辑正文");
    if (ifMatch !== undefined && ifMatch !== String(page.revision)) {
      throw new ConflictException("版本冲突（If-Match 不匹配），请刷新后重试");
    }
    const saved = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.page.updateMany({
        where: { id: pageId, revision: page.revision },
        data: {
          title: dto.title ?? page.title,
          content: { schema: "markdown-v1", markdown: dto.markdown, blocks: this.projectBlocks(dto.markdown) },
          revision: page.revision + 1,
          updatedBy: user.id,
        },
      });
      if (changed.count !== 1) throw new ConflictException("版本冲突（If-Match 不匹配），请刷新后重试");
      const updated = await tx.page.findUniqueOrThrow({
        where: { id: pageId },
        select: { id: true, revision: true, indexVersion: true, updatedAt: true },
      });
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason)
        SELECT id, space_id, revision, index_version,
               encode(sha256(convert_to(content::text, 'UTF8')), 'hex'), 'edited'
          FROM pages WHERE id = ${pageId}::uuid
        ON CONFLICT (page_id) DO UPDATE SET space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
          index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash, reason = 'edited',
          attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${page.spaceId}::uuid`;
      await bumpPages(tx, page.spaceId, onePageId(pageId));
      return updated;
    });
    await this.safeIndex(pageId);
    return saved;
  }

  async patch(user: AuthUser, pageId: string, dto: PatchPageDto, ifMatch?: string) {
    await this.acl.assertCan(user, pageId, "editor");
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page) throw new NotFoundException();
    if (ifMatch !== undefined && ifMatch !== String(page.revision)) {
      throw new ConflictException("版本冲突（If-Match 不匹配）");
    }
    const data: Record<string, unknown> = { updatedBy: user.id };
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.publicState !== undefined) data.publicState = dto.publicState;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.page.update({
        where: { id: pageId },
        data,
        select: { id: true, title: true, status: true, publicState: true, revision: true },
      });
      await bumpPages(tx, page.spaceId, onePageId(pageId));
      return updated;
    });
  }

  async remove(user: AuthUser, pageId: string) {
    const affected = await this.acl.softDeleteSubtree(user, pageId);
    return { ok: true, affected };
  }

  /**
   * Worker 写回抽取正文：以 revision 做 CAS（并发编辑则由编辑者胜，本次抽取作废），
   * 并限定仍是未解析的 file-v1，避免把笔记页误写成文件页结构。
   * 不写 updated_by：该列是 users.id 外键，Worker 不代表某个用户。
   */
  async persistExtracted(
    pageId: string,
    revision: number,
    patch: { pages: unknown; parsed: true; parse: Record<string, unknown> },
  ): Promise<boolean> {
    const page = await this.prisma.page.findUnique({ where: { id: pageId }, select: { content: true, spaceId: true } });
    if (!page) return false;
    const next = { ...((page.content ?? {}) as Record<string, unknown>), ...patch };
    const updated = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        UPDATE pages
           SET content = ${JSON.stringify(next)}::jsonb, revision = revision + 1, updated_at = now()
         WHERE id = ${pageId}::uuid
           AND revision = ${revision}
           AND type = 'file'
           AND content ->> 'schema' = 'file-v1'`;
      if (changed === 1) {
        await tx.$executeRaw`
          INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason)
          SELECT id, space_id, revision, index_version,
                 encode(sha256(convert_to(content::text, 'UTF8')), 'hex'), 'parsed'
            FROM pages WHERE id = ${pageId}::uuid
          ON CONFLICT (page_id) DO UPDATE SET space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
            index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash, reason = 'parsed',
            attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
        await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = (SELECT space_id FROM pages WHERE id = ${pageId}::uuid)`;
        await bumpPages(tx, page.spaceId, onePageId(pageId));
      }
      return changed;
    });
    return updated === 1;
  }

  /**
   * Worker 写回剪藏结果：CAS 限定「仍在抓取中/上次抓取已失败」的 webclip-v1 页，编辑/重建不会覆盖。
   * 标题与正文同一事务写入，避免正文已到而标题还是 URL 的中间态。
   * 允许 failed 进入：终态失败会把 status 置 failed，若不放开，该页的「重试」永远写不进去。
   */
  async persistClip(
    pageId: string,
    revision: number,
    data: { title: string; content: Record<string, unknown> },
  ): Promise<boolean> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        UPDATE pages
           SET title = ${data.title}, content = ${JSON.stringify(data.content)}::jsonb,
               revision = revision + 1, updated_at = now()
         WHERE id = ${pageId}::uuid
           AND revision = ${revision}
           AND type = 'webclip'
           AND content ->> 'schema' = 'webclip-v1'
           AND content ->> 'status' IN ('fetching', 'failed')`;
      if (changed === 1) {
        await tx.$executeRaw`
          INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason)
          SELECT id, space_id, revision, index_version,
                 encode(sha256(convert_to(content::text, 'UTF8')), 'hex'), 'parsed'
            FROM pages WHERE id = ${pageId}::uuid
          ON CONFLICT (page_id) DO UPDATE SET space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
            index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash, reason = 'parsed',
            attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
        await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = (SELECT space_id FROM pages WHERE id = ${pageId}::uuid)`;
        const { spaceId } = await tx.page.findUniqueOrThrow({ where: { id: pageId }, select: { spaceId: true } });
        await bumpPages(tx, spaceId, onePageId(pageId));
      }
      return changed;
    });
    return updated === 1;
  }

  /** 抓取最终失败：把 webclip 页从「抓取中」改成 failed，避免阅读页永远转圈。 */
  async markClipFailed(pageId: string, code: string, message: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.$executeRaw`
        UPDATE pages
           SET content = jsonb_set(jsonb_set(content, '{status}', '"failed"'),
                                   '{error}', ${JSON.stringify({ code, message })}::jsonb),
               revision = revision + 1, updated_at = now()
         WHERE id = ${pageId}::uuid
           AND type = 'webclip'
           AND content ->> 'status' = 'fetching'`;
      if (changed === 1) {
        const { spaceId } = await tx.page.findUniqueOrThrow({ where: { id: pageId }, select: { spaceId: true } });
        await bumpPages(tx, spaceId, onePageId(pageId));
      }
    });
  }

  async assertSpaceAdmin(user: AuthUser, pageId: string): Promise<void> {
    const spaceId = (
      await this.prisma.page.findUnique({ where: { id: pageId }, select: { spaceId: true } })
    )?.spaceId;
    if (!spaceId) throw new NotFoundException("页面不存在");
    const role = await resolveSpaceRole(this.prisma, user, spaceId);
    if (role !== "admin") throw new ForbiddenException("仅空间管理员可管理页面例外");
  }

  async listAcl(user: AuthUser, pageId: string) {
    await this.assertSpaceAdmin(user, pageId);
    return this.prisma.pageAcl.findMany({ where: { pageId }, orderBy: { createdAt: "asc" } });
  }

  /** 覆盖式设置某用户的页面例外（viewer/editor/none）。 */
  async setAcl(user: AuthUser, pageId: string, dto: SetAclDto) {
    await this.assertSpaceAdmin(user, pageId);
    const target = await this.prisma.user.findUnique({ where: { id: dto.userId } });
    if (!target) throw new NotFoundException("目标用户不存在");
    await this.prisma.$transaction(async (tx) => {
      await tx.pageAcl.upsert({
        where: { pageId_userId: { pageId, userId: dto.userId } },
        create: { pageId, userId: dto.userId, level: dto.level, grantedBy: user.id },
        update: { level: dto.level, grantedBy: user.id },
      });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = (SELECT space_id FROM pages WHERE id = ${pageId}::uuid)`;
    });
    return { ok: true };
  }
}
