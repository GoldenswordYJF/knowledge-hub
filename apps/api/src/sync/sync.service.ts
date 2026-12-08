import { BadRequestException, HttpException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AclService } from "../pages/acl.service";
import type { AuthUser } from "../common/auth-context";
import { clampLimit, decodeCursorMeta, encodeCursor, envelope, filtersHash } from "../common/cursor";
import type { SyncBootstrapDto } from "./dto";

/** 游标与墓碑同寿：30 天（契约 04 §5.11）。超期客户端须重新 bootstrap。 */
const CURSOR_TTL_MS = 30 * 86400_000;

type Key = { seq: bigint; id: string };

interface SyncItem {
  entityType: "page";
  entityId: string;
  op: "upsert" | "delete";
  revision: number | null;
  /** 正文版本＝pages.revision：正文每次变更必 +1；索引指针翻转不改正文，故不参与。 */
  contentVersion: number | null;
  updatedAt: string;
  data: Record<string, unknown>;
}

type UpsertRow = {
  id: string;
  space_id: string;
  parent_id: string | null;
  type: string;
  title: string;
  status: string;
  public_state: string;
  slug: string | null;
  position: number;
  revision: number;
  content: unknown;
  seq: bigint;
  created_at: Date;
  updated_at: Date;
};

/**
 * 离线增量同步（M2-A A.5）：seq 由写路在同事务 bump（common/sync-seq.ts），
 * 变更流直接由 pages + page_tombstones 推导，不另建变更日志表。
 * 快照固定 snapshotSeq：翻页期间被改的页 seq 升出快照，改由 /sync/changes 补齐，故不重不漏。
 * aclVersion 与快照三元组随游标签名下发（k 内），换权限即 409，篡改即 400。
 */
@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
  ) {}

  async bootstrap(user: AuthUser, dto: SyncBootstrapDto) {
    const limit = clampLimit(dto.limit);
    const space = await this.spaceRow(dto.spaceId);
    const expect = {
      u: user.id,
      f: filtersHash({ spaceId: dto.spaceId }),
      s: "sync.bootstrap",
      d: "asc" as const,
    };

    let snapshotSeq = space.syncSeq;
    let aclVersion = space.aclVersion;
    let snapshotAt = new Date().toISOString();
    let after: Key | null = null;

    if (dto.cursor) {
      const meta = decodeCursorMeta(dto.cursor, expect, ["seq", "id", "snapshotSeq", "aclVersion", "snapshotAt"]);
      this.assertFresh(meta.t);
      snapshotSeq = BigInt(String(meta.k.snapshotSeq));
      aclVersion = BigInt(String(meta.k.aclVersion));
      snapshotAt = String(meta.k.snapshotAt);
      if (aclVersion !== space.aclVersion) throw this.aclChanged();
      after = { seq: BigInt(String(meta.k.seq)), id: String(meta.k.id) };
    }
    await this.assertVisible(user, dto.spaceId);

    const rows = await this.upserts(user, dto.spaceId, after, limit + 1, snapshotSeq);
    const snap = { snapshotSeq: snapshotSeq.toString(), aclVersion: aclVersion.toString(), snapshotAt };
    const page = envelope(rows, limit, (last) =>
      encodeCursor({ ...expect, k: { seq: last.seq.toString(), id: last.id, ...snap } }),
    );
    return {
      items: page.items.map((r) => this.upsertItem(r)),
      ...snap,
      // 快照翻完后以此为起点调 /sync/changes，只取快照之后的增量。
      syncCursor: this.changesCursor(user, dto.spaceId, aclVersion, { seq: snapshotSeq, id: "" }),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  async changes(
    user: AuthUser,
    spaceId: string,
    cursor: string | undefined,
    updatedSince: string | undefined,
    rawLimit: string | undefined,
  ) {
    const limit = clampLimit(rawLimit);
    if (!spaceId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(spaceId)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "spaceId 须为 UUID" });
    }
    if (!cursor) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "缺少 cursor，请先 bootstrap" });
    // updatedSince 仅辅助提示：游标为权威，服务端不按时间二次过滤，避免时钟偏差导致漏项。
    if (updatedSince !== undefined && Number.isNaN(Date.parse(updatedSince))) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "updatedSince 不是合法时间" });
    }
    const space = await this.spaceRow(spaceId);
    const meta = decodeCursorMeta(
      cursor,
      { u: user.id, f: filtersHash({ spaceId }), s: "sync.changes", d: "asc" },
      ["seq", "id", "aclVersion"],
    );
    this.assertFresh(meta.t);
    if (BigInt(String(meta.k.aclVersion)) !== space.aclVersion) throw this.aclChanged();
    await this.assertVisible(user, spaceId);

    const after: Key = { seq: BigInt(String(meta.k.seq)), id: String(meta.k.id) };
    // 两路各取 limit+1 后按 (seq,id) 归并：全局前 limit+1 项必在其中，keyset 翻页不重不漏。
    const [ups, dels] = await Promise.all([
      this.upserts(user, spaceId, after, limit + 1, null),
      this.deletes(spaceId, after, limit + 1),
    ]);
    const merged = [
      ...ups.map((r) => ({ seq: r.seq, id: r.id, item: this.upsertItem(r) })),
      ...dels,
    ]
      .sort((a, b) => (a.seq === b.seq ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.seq < b.seq ? -1 : 1))
      .slice(0, limit + 1);
    const at = (k: Key) => this.changesCursor(user, spaceId, space.aclVersion, k);
    const page = envelope(merged, limit, (last) => at({ seq: last.seq, id: last.id }));
    const tail = merged.length ? merged[merged.length - 1]! : null;
    return {
      items: page.items.map((r) => r.item),
      aclVersion: space.aclVersion.toString(),
      // 末页 nextCursor=null，客户端以 syncCursor 续存位置（不丢推进）。
      syncCursor: at(tail ? { seq: tail.seq, id: tail.id } : after),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  private changesCursor(user: AuthUser, spaceId: string, aclVersion: bigint, k: Key): string {
    return encodeCursor({
      u: user.id,
      f: filtersHash({ spaceId }),
      s: "sync.changes",
      d: "asc",
      k: { seq: k.seq.toString(), id: k.id, aclVersion: aclVersion.toString() },
    });
  }

  /** snapshotSeq=null 表示取 seq 大于游标的现存页（changes）；否则取快照内 seq<=snapshotSeq。 */
  private async upserts(
    user: AuthUser,
    spaceId: string,
    after: Key | null,
    limit: number,
    snapshotSeq: bigint | null,
  ): Promise<UpsertRow[]> {
    const vis = this.acl.visiblePagesSql(user, [spaceId]);
    if (!vis) return [];
    const scope = snapshotSeq === null ? Prisma.sql`TRUE` : Prisma.sql`p.sync_seq <= ${snapshotSeq.toString()}::bigint`;
    const keyset = after ? this.keyset(Prisma.sql`p.sync_seq`, Prisma.sql`p.id`, after) : Prisma.sql``;
    return this.prisma.$queryRaw<UpsertRow[]>`
      WITH vis AS (${vis})
      SELECT p.id, p.space_id, p.parent_id, p.type, p.title, p.status, p.public_state, p.slug,
             p.position, p.revision, p.content, p.sync_seq AS seq, p.created_at, p.updated_at
        FROM pages p JOIN vis v ON v.page_id = p.id
       WHERE p.space_id = ${spaceId}::uuid AND ${scope} ${keyset}
       ORDER BY p.sync_seq ASC, p.id ASC LIMIT ${limit}`;
  }

  /** 墓碑只带 id/时间，不带正文，故无需行级 ACL；失权本身已由 aclVersion 409 拦下。 */
  private async deletes(
    spaceId: string,
    after: Key,
    limit: number,
  ): Promise<{ seq: bigint; id: string; item: SyncItem }[]> {
    const rows = await this.prisma.$queryRaw<{ page_id: string; seq: bigint; deleted_at: Date }[]>`
      SELECT page_id, seq, deleted_at FROM page_tombstones
       WHERE space_id = ${spaceId}::uuid
         ${this.keyset(Prisma.sql`seq`, Prisma.sql`page_id`, after)}
       ORDER BY seq ASC, page_id ASC LIMIT ${limit}`;
    return rows.map((r) => ({
      seq: r.seq,
      id: r.page_id,
      item: {
        entityType: "page",
        entityId: r.page_id,
        op: "delete",
        revision: null,
        contentVersion: null,
        updatedAt: r.deleted_at.toISOString(),
        data: { id: r.page_id, spaceId, deletedAt: r.deleted_at.toISOString() },
      },
    }));
  }

  /** id 为空＝快照起点游标：严格 seq>，否则同 seq 的快照内页会被重复下发。 */
  private keyset(seqCol: Prisma.Sql, idCol: Prisma.Sql, after: Key): Prisma.Sql {
    const seq = after.seq.toString();
    return after.id
      ? Prisma.sql`AND (${seqCol}, ${idCol}) > (${seq}::bigint, ${after.id}::uuid)`
      : Prisma.sql`AND ${seqCol} > ${seq}::bigint`;
  }

  private upsertItem(r: UpsertRow): SyncItem {
    return {
      entityType: "page",
      entityId: r.id,
      op: "upsert",
      revision: r.revision,
      contentVersion: r.revision,
      updatedAt: r.updated_at.toISOString(),
      data: {
        id: r.id,
        spaceId: r.space_id,
        parentId: r.parent_id,
        type: r.type,
        title: r.title,
        status: r.status,
        publicState: r.public_state,
        slug: r.slug,
        position: r.position,
        revision: r.revision,
        content: r.content,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      },
    };
  }

  private async spaceRow(spaceId: string): Promise<{ syncSeq: bigint; aclVersion: bigint }> {
    const s = await this.prisma.space.findUnique({
      where: { id: spaceId },
      select: { syncSeq: true, aclVersion: true },
    });
    if (!s) throw new NotFoundException("空间不存在或无访问权限");
    return s;
  }

  private async assertVisible(user: AuthUser, spaceId: string): Promise<void> {
    const visible = await this.acl.visibleSpaceIds(user, [spaceId]);
    if (!visible.includes(spaceId)) throw new NotFoundException("空间不存在或无访问权限");
  }

  private assertFresh(issuedAt: number): void {
    if (Date.now() - issuedAt > CURSOR_TTL_MS) {
      throw new HttpException({ code: "CURSOR_EXPIRED", message: "同步游标已过期，请重新 bootstrap" }, 410);
    }
  }

  private aclChanged(): HttpException {
    return new HttpException(
      { code: "ACL_CHANGED", message: "空间权限已变更，请清除该空间离线正文缓存并重新 bootstrap" },
      409,
    );
  }
}