import { Inject, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import { STORAGE, type StoragePort } from "../storage/storage.port";
import { onePageId, tombstonePages } from "../common/sync-seq";

export interface PurgeResult {
  retentionDays: number;
  cutoff: string;
  candidates: number;
  deletedPages: number;
  citationsMarked: number;
  objectsRemoved: number;
  skipped: number;
}

/**
 * 6.8 保留策略：软删超过 retention.days 的页面物理清理。
 * 同一事务内先把引用置 page_deleted 再删页（N7）——page_id 为 SET NULL，
 * 不先写状态就永不可达；子树按“无子先行”倒序删除，满足 parent FK RESTRICT。
 */
@Injectable()
export class RetentionService {
  private readonly log = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async purge(): Promise<PurgeResult> {
    const { retention } = await this.settings.get();
    const cutoff = new Date(Date.now() - retention.days * 24 * 60 * 60 * 1000);

    const rows = await this.prisma.page.findMany({
      where: { deletedAt: { lt: cutoff } },
      select: { id: true },
    });
    const result: PurgeResult = {
      retentionDays: retention.days,
      cutoff: cutoff.toISOString(),
      candidates: rows.length,
      ...(await this.purgeSet(new Set(rows.map((r) => r.id)))),
    };
    if (rows.length) this.log.log(JSON.stringify({ event: "retention.purge", ...result }));
    // 墓碑保留 ≥30 天（契约 04 §5.11），到期随保留任务一并清理。
    const tombs = await this.prisma.$executeRaw`DELETE FROM page_tombstones WHERE purge_after < now()`;
    if (tombs) this.log.log(JSON.stringify({ event: "retention.tombstones", purged: tombs }));
    return result;
  }

  /**
   * 回收站「彻底删除」：不等保留期，立即物理清理给定页面及其全部后代。
   * 入参只给子树根也要展开整棵子树，否则 child-first 循环会因存在子页而跳过。
   */
  async purgeByIds(ids: string[]): Promise<PurgeResult> {
    const { retention } = await this.settings.get();
    const rows = ids.length
      ? await this.prisma.$queryRaw<{ id: string }[]>`
          WITH RECURSIVE seed AS (
            SELECT id FROM pages WHERE deleted_at IS NOT NULL AND id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          ),
          sub AS (
            SELECT id FROM seed
            UNION ALL
            SELECT c.id FROM pages c JOIN sub s ON c.parent_id = s.id
          )
          SELECT id FROM sub`
      : [];
    return {
      retentionDays: retention.days,
      cutoff: new Date().toISOString(),
      candidates: rows.length,
      ...(await this.purgeSet(new Set(rows.map((r) => r.id)))),
    };
  }

  /** 无子先行倒序物理删除；返回剩余无法推进的页数（正常子树软删下为 0）。 */
  private async purgeSet(remaining: Set<string>): Promise<{
    deletedPages: number;
    citationsMarked: number;
    objectsRemoved: number;
    skipped: number;
  }> {
    let deletedPages = 0;
    let citationsMarked = 0;
    let objectsRemoved = 0;

    while (remaining.size) {
      let progress = false;
      for (const id of [...remaining]) {
        const children = await this.prisma.page.count({ where: { parentId: id } });
        if (children > 0) continue;

        const objects = await this.prisma.object.findMany({
          where: { pages: { some: { pageId: id } } },
          select: { id: true, sha256: true, storageKey: true },
        });

        const marked = await this.prisma.$transaction(async (tx) => {
          const owner = await tx.page.findUnique({ where: { id }, select: { spaceId: true } });
          // 硬 purge 前确保墓碑存在：软删已写过则保留原 seq，不重复宣告删除。
          const tomb = await tx.pageTombstone.findUnique({ where: { pageId: id }, select: { pageId: true } });
          if (owner && !tomb) await tombstonePages(tx, owner.spaceId, onePageId(id));
          const n = await tx.$executeRaw`
            UPDATE message_citations SET status = 'page_deleted' WHERE page_id = ${id}::uuid`;
          await tx.$executeRaw`DELETE FROM pages WHERE id = ${id}::uuid`;
          return n;
        });

        for (const obj of objects) {
          const removed = await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kh-object-sha:${obj.sha256}`}, 0))`;
            const refs = await tx.pageObject.count({ where: { objectId: obj.id } });
            if (refs > 0) return false;
            await tx.object.delete({ where: { id: obj.id } });
            return true;
          });
          if (removed) {
            await this.storage.remove(obj.storageKey).catch((err) => {
              this.log.warn(`对象字节删除失败 ${obj.storageKey}: ${String(err)}`);
            });
            objectsRemoved += 1;
          }
        }

        citationsMarked += marked;
        deletedPages += 1;
        remaining.delete(id);
        progress = true;
      }
      if (!progress) break; // 剩余页仍有未过期子页（正常软删整棵子树下不会发生）
    }

    return { deletedPages, citationsMarked, objectsRemoved, skipped: remaining.size };
  }
}