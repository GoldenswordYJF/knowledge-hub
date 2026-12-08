import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/** 单页 id 集合（多数 bump 点只动一页）。 */
export function onePageId(pageId: string): Prisma.Sql {
  return Prisma.sql`SELECT ${pageId}::uuid AS id`;
}

/** 多页 id 集合（子树软删/还原用 UPDATE … RETURNING 取实际受影响行）。 */
export function pageIds(ids: string[]): Prisma.Sql {
  if (!ids.length) return Prisma.sql`SELECT NULL::uuid AS id WHERE false`;
  return Prisma.sql`SELECT v.id FROM (VALUES ${Prisma.join(ids.map((i) => Prisma.sql`(${i}::uuid)`))}) AS v(id)`;
}

/**
 * 空间内单调 seq：一次操作分配一个 seq，套用到该批全部页面（契约 05 §6.8.1「空间内单调递增」）。
 * 变更流按 (seq,id) keyset 翻页，故同批共号不会重漏。必须在写页面的同一事务内调用。
 * seq 全程留在 SQL 内传递：Prisma raw 参数不接受 JS bigint（会写成 NULL）。
 */
export async function bumpPages(tx: Tx, spaceId: string, idsSql: Prisma.Sql): Promise<void> {
  await tx.$executeRaw`
    WITH s AS (UPDATE spaces SET sync_seq = sync_seq + 1 WHERE id = ${spaceId}::uuid RETURNING sync_seq)
    UPDATE pages p SET sync_seq = s.sync_seq FROM s WHERE p.id IN (${idsSql})`;
}

/** 软删/硬 purge：bump 后为每个后代写墓碑，保留 30 天（契约 04 §5.11）。 */
export async function tombstonePages(tx: Tx, spaceId: string, idsSql: Prisma.Sql): Promise<void> {
  await bumpPages(tx, spaceId, idsSql);
  await tx.$executeRaw`
    INSERT INTO page_tombstones (page_id, space_id, seq, deleted_at, purge_after)
    SELECT p.id, p.space_id, p.sync_seq, coalesce(p.deleted_at, now()), now() + interval '30 days'
      FROM pages p WHERE p.id IN (${idsSql})
    ON CONFLICT (page_id) DO UPDATE
      SET seq = EXCLUDED.seq, deleted_at = EXCLUDED.deleted_at, purge_after = EXCLUDED.purge_after`;
}

/** 还原：撤墓碑。同批已 bump 出新 seq，客户端按 upsert 收敛，不会再收到旧 delete。 */
export async function clearTombstones(tx: Tx, idsSql: Prisma.Sql): Promise<void> {
  await tx.$executeRaw`DELETE FROM page_tombstones WHERE page_id IN (${idsSql})`;
}