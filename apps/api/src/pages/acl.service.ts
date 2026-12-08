import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { resolveSpaceRole } from "../spaces/space-role";
import { SettingsService } from "../settings/settings.service";
import { bumpPages, clearTombstones, onePageId, pageIds, tombstonePages } from "../common/sync-seq";
import type { AuthUser } from "../common/auth-context";

export type AclLevel = "none" | "viewer" | "editor";
const RANK: Record<AclLevel, number> = { none: 0, viewer: 1, editor: 2 };

type Row = {
  id: string;
  space_id: string;
  parent_id: string | null;
  title: string;
  type: string;
  status: string;
  filename: string | null;
  mime: string | null;
  position: number;
  createdAt: Date;
  updatedAt: Date;
};

export type TrashRow = {
  id: string;
  title: string;
  type: string;
  filename: string | null;
  mime: string | null;
  deletedAt: Date;
  subtreeDocs: number;
  bytes: string;
  purgeAt: Date;
};

@Injectable()
export class AclService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** 用户可见的空间集合：成员空间 ∪ 存在有效页面授权的空间，均排除归档。 */
  async visibleSpaceIds(user: AuthUser, candidateSpaceIds?: string[]): Promise<string[]> {
    const candidates = candidateSpaceIds ? [...new Set(candidateSpaceIds)] : null;
    if (candidates?.length === 0) return [];
    if (user.isSystemAdmin) {
      const rows = await this.prisma.space.findMany({
        where: { archivedAt: null, ...(candidates ? { id: { in: candidates } } : {}) },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    }
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE anc AS (
        SELECT p.id AS page_id, p.id AS node_id, 0 AS depth,
               ARRAY[p.id] AS node_path, p.space_id
          FROM pages p JOIN spaces s ON s.id = p.space_id
         WHERE p.deleted_at IS NULL AND s.archived_at IS NULL
           AND ${candidates
             ? Prisma.sql`s.id IN (${Prisma.join(candidates.map((id) => Prisma.sql`${id}::uuid`))})`
             : Prisma.sql`TRUE`}
        UNION ALL
        SELECT a.page_id, p.parent_id, a.depth + 1, a.node_path || p.parent_id, a.space_id
          FROM anc a JOIN pages p ON p.id = a.node_id
         WHERE p.parent_id IS NOT NULL AND p.deleted_at IS NULL
           AND NOT (p.parent_id = ANY(a.node_path))
      ),
      nearest AS (
        SELECT DISTINCT ON (a.page_id) a.page_id, pa.level
          FROM anc a JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = ${user.id}::uuid
         ORDER BY a.page_id, a.depth
      )
      SELECT s.id FROM spaces s
       WHERE s.archived_at IS NULL
         AND ${candidates
           ? Prisma.sql`s.id IN (${Prisma.join(candidates.map((id) => Prisma.sql`${id}::uuid`))})`
           : Prisma.sql`TRUE`}
         AND (
           EXISTS (SELECT 1 FROM space_members m WHERE m.space_id = s.id AND m.user_id = ${user.id}::uuid)
           OR EXISTS (
             SELECT 1 FROM pages p
               LEFT JOIN nearest n ON n.page_id = p.id
               LEFT JOIN space_members m ON m.space_id = p.space_id AND m.user_id = ${user.id}::uuid
              WHERE p.space_id = s.id AND p.deleted_at IS NULL
                AND CASE WHEN n.level IS NOT NULL THEN n.level IN ('viewer','editor') ELSE m.user_id IS NOT NULL END
           )
         )`;
    return rows.map((r) => r.id);
  }

  /**
   * 设计 6.6 的唯一可见页谓词（search / suggest / recent / page-ask / 引用重校验复用）。
   * 返回产出 `page_id` 列的 SELECT；候选集为空返回 null（调用方不得下发 SQL）。
   */
  visiblePagesSql(user: AuthUser, candidateSpaceIds: string[]): Prisma.Sql | null {
    return this.pageAccessSql(user, candidateSpaceIds, "viewer");
  }

  editablePagesSql(user: AuthUser, candidateSpaceIds: string[]): Prisma.Sql | null {
    return this.pageAccessSql(user, candidateSpaceIds, "editor");
  }

  private pageAccessSql(user: AuthUser, candidateSpaceIds: string[], min: "viewer" | "editor"): Prisma.Sql | null {
    if (candidateSpaceIds.length === 0) return null;
    if (user.isSystemAdmin) {
      return Prisma.sql`
        SELECT p.id AS page_id FROM pages p
        WHERE p.deleted_at IS NULL
          AND p.space_id IN (${Prisma.join(candidateSpaceIds.map((id) => Prisma.sql`${id}::uuid`))})`;
    }
    return Prisma.sql`
      WITH RECURSIVE anc AS (
        SELECT p.id AS page_id, p.id AS node_id, 0 AS depth, ARRAY[p.id] AS node_path
        FROM pages p
        WHERE p.deleted_at IS NULL AND p.space_id IN (${Prisma.join(candidateSpaceIds.map((id) => Prisma.sql`${id}::uuid`))})
        UNION ALL
        SELECT a.page_id, p.parent_id, a.depth + 1, a.node_path || p.parent_id
        FROM anc a
        JOIN pages p ON p.id = a.node_id
        WHERE p.parent_id IS NOT NULL AND p.deleted_at IS NULL
          AND NOT (p.parent_id = ANY(a.node_path))
      ),
      nearest AS (
        SELECT DISTINCT ON (a.page_id) a.page_id, pa.level
        FROM anc a
        JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = ${user.id}::uuid
        ORDER BY a.page_id, a.depth
      )
      SELECT p.id AS page_id
      FROM pages p
      LEFT JOIN nearest n ON n.page_id = p.id
      LEFT JOIN space_members m ON m.space_id = p.space_id AND m.user_id = ${user.id}::uuid
      WHERE p.deleted_at IS NULL
        AND p.space_id IN (${Prisma.join(candidateSpaceIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND ${min === "viewer"
         ? Prisma.sql`CASE WHEN n.level IS NOT NULL THEN n.level IN ('viewer','editor') ELSE m.user_id IS NOT NULL END`
         : Prisma.sql`CASE WHEN n.level IS NOT NULL THEN n.level = 'editor' ELSE m.role IN ('admin','editor') END`}`;
  }

  /** 批量可见性：一次查询判定一组页面（历史引用的重鉴权用，避免逐页往返）。 */
  async visiblePageIdsFor(user: AuthUser, pageIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(pageIds.filter(Boolean))];
    if (ids.length === 0) return new Set();
    const spaces = await this.visibleSpaceIds(user);
    if (spaces.length === 0) return new Set();
    const sql = this.visiblePagesSql(user, spaces);
    if (!sql) return new Set();
    const rows = await this.prisma.$queryRaw<{ page_id: string }[]>`
      WITH vis AS (${sql})
      SELECT v.page_id FROM vis v
      WHERE v.page_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`;
    return new Set(rows.map((r) => r.page_id));
  }

  /** 某页面对该用户的有效层级：归档空间恒 none；最近祖先例外 > 空间成员角色；系统管理员恒为 editor。 */
  async effectiveLevel(user: AuthUser, pageId: string): Promise<AclLevel> {
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { id: true, spaceId: true, deletedAt: true, space: { select: { archivedAt: true } } },
    });
    if (!page || page.deletedAt) throw new NotFoundException("页面不存在");
    if (page.space.archivedAt) return "none";
    if (user.isSystemAdmin) return "editor";

    // 最近祖先例外（含自身），软删祖先截断
    const rows = await this.prisma.$queryRaw<
      { level: AclLevel }[]
    >`WITH RECURSIVE anc AS (
        SELECT p.id AS page_id, p.id AS node_id, 0 AS depth, ARRAY[p.id] AS node_path
        FROM pages p
        WHERE p.id = ${pageId}::uuid AND p.deleted_at IS NULL
        UNION ALL
        SELECT a.page_id, pp.parent_id, a.depth + 1, a.node_path || pp.parent_id
        FROM anc a JOIN pages pp ON pp.id = a.node_id
        WHERE pp.parent_id IS NOT NULL AND pp.deleted_at IS NULL
          AND NOT (pp.parent_id = ANY(a.node_path))
      ),
      nearest AS (
        SELECT DISTINCT ON (a.page_id) pa.level
        FROM anc a JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = ${user.id}::uuid
        ORDER BY a.page_id, a.depth
      )
      SELECT level FROM nearest`;

    if (rows.length > 0) return rows[0]!.level;

    const m = await this.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: page.spaceId, userId: user.id } },
    });
    if (!m) return "none";
    return m.role === "viewer" ? "viewer" : "editor";
  }

  async assertCan(user: AuthUser, pageId: string, min: AclLevel): Promise<AclLevel> {
    const level = await this.effectiveLevel(user, pageId);
    if (RANK[level] < RANK[min]) throw new ForbiddenException("页面无权限");
    return level;
  }

  /** 列出某空间下（可选父节点）该用户可见的子页面（ACL 过滤）；flat 忽略层级，返回整空间可见页。
   *  keyset 翻页：after 为上一页末行 (position,id)，排序快照语义（移动后客户端应重拉）。 */
  async listVisiblePages(
    user: AuthUser,
    spaceId: string,
    parentId: string | null,
    opts: {
      limit?: number;
      flat?: boolean;
      sort?: "position" | "created";
      after?: { id: string; position?: number; createdAt?: string };
    } = {},
  ): Promise<Row[]> {
    const { limit = 100, flat = false, after, sort = "position" } = opts;
    const byCreated = sort === "created";
    const visible = await this.visibleSpaceIds(user);
    if (!visible.includes(spaceId)) return [];
    const keyset = (alias: string) =>
      !after
        ? Prisma.sql``
        : byCreated
          ? Prisma.sql`AND (${Prisma.raw(alias)}created_at, ${Prisma.raw(alias)}id) < (${new Date(after.createdAt!)}::timestamptz, ${after.id}::uuid)`
          : Prisma.sql`AND (${Prisma.raw(alias)}position, ${Prisma.raw(alias)}id) > (${after.position}, ${after.id}::uuid)`;
    const order = (alias: string) =>
      byCreated
        ? Prisma.sql`ORDER BY ${Prisma.raw(alias)}created_at DESC, ${Prisma.raw(alias)}id DESC`
        : Prisma.sql`ORDER BY ${Prisma.raw(alias)}position ASC, ${Prisma.raw(alias)}id ASC`;

    if (user.isSystemAdmin) {
      return this.prisma.$queryRaw<Row[]>`
        SELECT id, space_id, parent_id, title, type, status,
               content->>'filename' AS filename, content->>'mime' AS mime, position,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM pages
        WHERE deleted_at IS NULL AND space_id = ${spaceId}::uuid
          AND ${flat ? Prisma.sql`TRUE` : parentId ? Prisma.sql`parent_id = ${parentId}::uuid` : Prisma.sql`parent_id IS NULL`}
          ${keyset("")}
        ${order("")} LIMIT ${limit}`;
    }

    return this.prisma.$queryRaw<Row[]>`
      WITH RECURSIVE anc AS (
        SELECT p.id AS page_id, p.id AS node_id, 0 AS depth, ARRAY[p.id] AS node_path
        FROM pages p
        WHERE p.deleted_at IS NULL AND p.space_id = ${spaceId}::uuid
        UNION ALL
        SELECT a.page_id, pp.parent_id, a.depth + 1, a.node_path || pp.parent_id
        FROM anc a JOIN pages pp ON pp.id = a.node_id
        WHERE pp.parent_id IS NOT NULL AND pp.deleted_at IS NULL
          AND NOT (pp.parent_id = ANY(a.node_path))
      ),
      nearest AS (
        SELECT DISTINCT ON (a.page_id) a.page_id, pa.level
        FROM anc a JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = ${user.id}::uuid
        ORDER BY a.page_id, a.depth
      )
      SELECT p.id, p.space_id, p.parent_id, p.title, p.type, p.status,
             p.content->>'filename' AS filename, p.content->>'mime' AS mime, p.position,
             p.created_at AS "createdAt", p.updated_at AS "updatedAt"
      FROM pages p
      LEFT JOIN nearest n ON n.page_id = p.id
      LEFT JOIN space_members m ON m.space_id = p.space_id AND m.user_id = ${user.id}::uuid
      WHERE p.deleted_at IS NULL AND p.space_id = ${spaceId}::uuid
        AND ${flat ? Prisma.sql`TRUE` : parentId ? Prisma.sql`p.parent_id = ${parentId}::uuid` : Prisma.sql`p.parent_id IS NULL`}
        AND CASE WHEN n.level IS NOT NULL THEN n.level IN ('viewer','editor') ELSE m.user_id IS NOT NULL END
        ${keyset("p.")}
      ${order("p.")} LIMIT ${limit}`;
  }

  /** 整棵子树软删除（回收站）。 */
  async softDeleteSubtree(user: AuthUser, pageId: string): Promise<number> {
    await this.assertCan(user, pageId, "editor");
    const owner = await this.prisma.page.findUnique({ where: { id: pageId }, select: { spaceId: true } });
    if (!owner) return 0;
    const res = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE sub AS (
          SELECT id, ARRAY[id] AS node_path FROM pages WHERE id = ${pageId}::uuid AND deleted_at IS NULL
          UNION ALL
          SELECT c.id, s.node_path || c.id FROM pages c JOIN sub s ON c.parent_id = s.id
           WHERE c.deleted_at IS NULL AND NOT (c.id = ANY(s.node_path))
        )
        UPDATE pages p SET deleted_at = now() WHERE p.id IN (SELECT id FROM sub) RETURNING p.id`;
      const n = deleted.length;
      await tombstonePages(tx, owner.spaceId, pageIds(deleted.map((d) => d.id)));
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${owner.spaceId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, dirty_at)
        SELECT id, space_id, revision, index_version,
               encode(sha256(convert_to(content::text, 'UTF8')), 'hex'),
               'deleted', now()
          FROM pages WHERE id = ${pageId}::uuid OR id IN (
            WITH RECURSIVE sub AS (
              SELECT id, ARRAY[id] AS node_path FROM pages WHERE id = ${pageId}::uuid
              UNION ALL SELECT c.id, s.node_path || c.id FROM pages c JOIN sub s ON c.parent_id = s.id
               WHERE NOT (c.id = ANY(s.node_path))
            ) SELECT id FROM sub
          )
        ON CONFLICT (page_id) DO UPDATE SET reason = 'deleted', dirty_at = now(),
          page_revision = EXCLUDED.page_revision, index_version = EXCLUDED.index_version,
          content_hash = EXCLUDED.content_hash, attempts = 0, next_attempt_at = NULL
         WHERE (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version)
            <= (EXCLUDED.page_revision, EXCLUDED.index_version)`;
      return n;
    });
    return res;
  }

  /** 回收站访问：已删页无法走 effectiveLevel（按不存在处理），改按空间角色判定。 */
  private async trashRole(user: AuthUser, pageId: string): Promise<{ spaceId: string; role: string | null }> {
    const page = await this.prisma.page.findUnique({ where: { id: pageId }, select: { spaceId: true } });
    if (!page) throw new NotFoundException("页面不存在");
    const role = user.isSystemAdmin ? "admin" : await resolveSpaceRole(this.prisma, user, page.spaceId);
    return { spaceId: page.spaceId, role };
  }

  /**
   * 回收站只读鉴权：页面已软删时按空间角色返回层级（供内容/对象浏览），
   * 未删页或非成员返回 null——正常页仍走 effectiveLevel，不在这里放宽。
   */
  async trashReadLevel(user: AuthUser, pageId: string): Promise<AclLevel | null> {
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { spaceId: true, deletedAt: true, space: { select: { archivedAt: true } } },
    });
    if (!page || !page.deletedAt || page.space.archivedAt) return null;
    if (user.isSystemAdmin) return "editor";
    const role = await resolveSpaceRole(this.prisma, user, page.spaceId);
    if (!role) return null;
    return role === "viewer" ? "viewer" : "editor";
  }

  /** 彻底删除前的逐页空间鉴权（调用方不得把未鉴权的 id 交给清理器）。 */
  async assertTrashEditable(user: AuthUser, ids: string[]): Promise<void> {
    for (const id of new Set(ids)) {
      const { role } = await this.trashRole(user, id);
      if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
    }
  }

  /** 批量软删除：先整体鉴权（任一无权限则整批不执行），再逐棵子树落回收站。 */
  async softDeleteMany(user: AuthUser, spaceId: string, ids: string[]): Promise<{ affected: number; roots: number }> {
    const role = user.isSystemAdmin ? "admin" : await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
    const targets: string[] = [];
    for (const id of new Set(ids)) {
      const owner = await this.prisma.page.findUnique({ where: { id }, select: { spaceId: true, deletedAt: true } });
      if (!owner || owner.deletedAt || owner.spaceId !== spaceId) continue;
      await this.assertCan(user, id, "editor");
      targets.push(id);
    }
    let affected = 0;
    for (const id of targets) affected += await this.softDeleteSubtree(user, id);
    return { affected, roots: targets.length };
  }

  /** 从回收站恢复整棵子树；父页仍在回收站时拒绝（否则会造出孤儿层）。 */
  async restoreSubtree(user: AuthUser, pageId: string): Promise<number> {
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { spaceId: true, parentId: true, deletedAt: true, slug: true },
    });
    if (!page || !page.deletedAt) throw new NotFoundException("页面不在回收站");
    const { role } = await this.trashRole(user, pageId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
    if (page.parentId) {
      const parent = await this.prisma.page.findUnique({ where: { id: page.parentId }, select: { deletedAt: true } });
      if (parent?.deletedAt) throw new ConflictException("父页面仍在回收站，请先恢复上层文档");
    }
    if (page.slug) {
      const clash = await this.prisma.page.findFirst({
        where: { spaceId: page.spaceId, slug: page.slug, deletedAt: null },
        select: { id: true },
      });
      if (clash) throw new ConflictException(`同名 slug 已被其他文档占用，无法恢复`);
    }
    return this.prisma.$transaction(async (tx) => {
      const restored = await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE sub AS (
          SELECT id, ARRAY[id] AS node_path FROM pages WHERE id = ${pageId}::uuid AND deleted_at IS NOT NULL
          UNION ALL
          SELECT c.id, s.node_path || c.id FROM pages c JOIN sub s ON c.parent_id = s.id
           WHERE c.deleted_at IS NOT NULL AND NOT (c.id = ANY(s.node_path))
        )
        UPDATE pages p SET deleted_at = NULL WHERE p.id IN (SELECT id FROM sub) RETURNING p.id`;
      const n = restored.length;
      const ids = pageIds(restored.map((r) => r.id));
      await bumpPages(tx, page.spaceId, ids);
      await clearTombstones(tx, ids);
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${page.spaceId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, dirty_at)
        SELECT id, space_id, revision, index_version,
               encode(sha256(convert_to(content::text, 'UTF8')), 'hex'),
               'restored', now()
          FROM pages WHERE id = ${pageId}::uuid OR id IN (
            WITH RECURSIVE sub AS (
              SELECT id, ARRAY[id] AS node_path FROM pages WHERE id = ${pageId}::uuid
              UNION ALL SELECT c.id, s.node_path || c.id FROM pages c JOIN sub s ON c.parent_id = s.id
               WHERE NOT (c.id = ANY(s.node_path))
            ) SELECT id FROM sub
          )
        ON CONFLICT (page_id) DO UPDATE SET reason = 'restored', dirty_at = now(),
          page_revision = EXCLUDED.page_revision, index_version = EXCLUDED.index_version,
          content_hash = EXCLUDED.content_hash, attempts = 0, next_attempt_at = NULL
         WHERE (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version)
            <= (EXCLUDED.page_revision, EXCLUDED.index_version)`;
      return n;
    });
  }

  /** 批量恢复：逐棵处理，跳过因父页未恢复而无法恢复的项并回报。 */
  async restoreMany(user: AuthUser, ids: string[]): Promise<{ restored: number; skipped: string[] }> {
    let restored = 0;
    const skipped: string[] = [];
    for (const id of new Set(ids)) {
      try {
        restored += await this.restoreSubtree(user, id);
      } catch (err) {
        if (err instanceof ConflictException || err instanceof ForbiddenException) skipped.push(id);
        else throw err;
      }
    }
    return { restored, skipped };
  }

  /** 回收站列表：只列每棵已删子树的根（父页未删或无父），附带子树文档数与字节数。 */
  async listTrash(user: AuthUser, spaceId: string, take = 200): Promise<TrashRow[]> {
    const role = user.isSystemAdmin ? "admin" : await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role) throw new ForbiddenException("非该空间成员");
    const { retention } = await this.settings.get();
    const rows = await this.prisma.$queryRaw<Omit<TrashRow, "purgeAt">[]>`
      WITH RECURSIVE roots AS (
        SELECT p.id, p.title, p.type, p.deleted_at AS "deletedAt",
               p.content ->> 'filename' AS filename, p.content ->> 'mime' AS mime
        FROM pages p
        WHERE p.space_id = ${spaceId}::uuid AND p.deleted_at IS NOT NULL
          AND (p.parent_id IS NULL
               OR NOT EXISTS (SELECT 1 FROM pages par WHERE par.id = p.parent_id AND par.deleted_at IS NOT NULL))
      ),
      sub AS (
        SELECT r.id AS root_id, r.id AS node_id, 0 AS depth FROM roots r
        UNION ALL
        SELECT s.root_id, c.id, s.depth + 1 FROM sub s JOIN pages c ON c.parent_id = s.node_id WHERE s.depth < 64
      )
      SELECT r.id, r.title, r.type, r."deletedAt", r.filename, r.mime,
             (SELECT count(*)::int FROM sub s WHERE s.root_id = r.id) AS "subtreeDocs",
             (SELECT coalesce(sum(o.size), 0)::text FROM sub s
                JOIN page_objects po ON po.page_id = s.node_id
                JOIN objects o ON o.id = po.object_id
               WHERE s.root_id = r.id) AS bytes
      FROM roots r
      ORDER BY r."deletedAt" DESC LIMIT ${take}`;
    return rows.map((r) => ({
      ...r,
      purgeAt: new Date(r.deletedAt.getTime() + retention.days * 86400000),
    }));
  }

  /** 移动/排序：同空间、目标父非自身后代（防环）。 */
  async move(user: AuthUser, pageId: string, newParentId: string | null, position: number) {
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page || page.deletedAt) throw new NotFoundException("页面不存在");
    await this.assertCan(user, pageId, "editor");
    if (newParentId === pageId) throw new ForbiddenException("不能移动到自身");
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM spaces WHERE id = ${page.spaceId}::uuid FOR UPDATE`;
      const current = await tx.page.findUnique({ where: { id: pageId } });
      if (!current || current.deletedAt) throw new NotFoundException("页面不存在");
      if (newParentId) {
        const target = await tx.page.findUnique({ where: { id: newParentId } });
        if (!target || target.deletedAt) throw new NotFoundException("目标父页面不存在");
        if (target.spaceId !== current.spaceId) throw new ForbiddenException("仅允许同空间移动");
        const descendants = await tx.$queryRaw<{ id: string }[]>`
          WITH RECURSIVE sub AS (
            SELECT id, ARRAY[id] AS node_path FROM pages WHERE id = ${pageId}::uuid
            UNION ALL
            SELECT c.id, s.node_path || c.id FROM pages c JOIN sub s ON c.parent_id = s.id
             WHERE c.deleted_at IS NULL AND NOT (c.id = ANY(s.node_path))
          )
          SELECT id FROM sub`;
        if (descendants.some((d) => d.id === newParentId)) {
          throw new ForbiddenException("不能移动到自身的后代（成环）");
        }
      }
      const moved = await tx.page.update({
        where: { id: pageId },
        data: { parentId: newParentId, position, updatedBy: user.id },
      });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = ${current.spaceId}::uuid`;
      await bumpPages(tx, current.spaceId, onePageId(pageId));
      return moved;
    });
  }
}
