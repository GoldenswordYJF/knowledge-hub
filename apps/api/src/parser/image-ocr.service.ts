import { Inject, Injectable, Logger } from "@nestjs/common";
import { OCR_INLINE_ENGINE } from "@kh/shared";
import { env } from "../config/env";
import { PrismaService } from "../prisma/prisma.service";
import { STORAGE, type StoragePort } from "../storage/storage.port";
import { ParseTerminalError, ParserService, type OcrBatchItem } from "./parser.service";

/** 单图字节上限：webclip 正文图实测几百 KB，超限的是原图直链，识别收益低且把整批拖长。 */
const MAX_OCR_IMAGE_BYTES = 16 * 1024 * 1024;

export interface PageImageOcrSummary {
  requested: number;
  hit: number;
  empty: number;
  failed: number;
  declined: number;
  note?: string;
}

interface PendingImage {
  object_id: string;
  storage_key: string;
  mime: string;
  size: bigint;
}

/**
 * 纯图页正文图的内联识别（设计 3.3.4 补口）：webclip 页的 `role='attachment'` 图片对象
 * 在索引之前识别一次，结果按**对象**存进 `object_ocr`。
 *
 * 为什么不在 pages.content 里存识别文本：图片是内容寻址的，同一张图会被多篇引用，
 * 存页面里等于每次引用都重烧一次算力；而且正文一涨就抬 revision，把图谱/索引全卷进重算。
 * 为什么整批失败不写 error 行：环境抖动（venv 不在、超时）若被缓存成终态，
 * 这些图就永远不会再被识别——只有图片自身的问题（解码失败、无文字）才配缓存。
 */
@Injectable()
export class ImageOcrService {
  private readonly log = new Logger(ImageOcrService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: ParserService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  /** 这页尚未识别过的正文图（按登记顺序，够一批就停；下次索引再补后面的）。 */
  async pendingImages(pageId: string, limit: number): Promise<PendingImage[]> {
    return this.prisma.$queryRaw<PendingImage[]>`
      SELECT po.object_id, o.storage_key, o.mime, o.size
        FROM page_objects po
        JOIN objects o ON o.id = po.object_id
       WHERE po.page_id = ${pageId}::uuid
         AND po.role = 'attachment'
         AND o.mime LIKE 'image/%'
         AND NOT EXISTS (
           SELECT 1 FROM object_ocr t WHERE t.object_id = po.object_id AND t.engine = ${OCR_INLINE_ENGINE})
       ORDER BY po.created_at, po.object_id
       LIMIT ${limit}`;
  }

  /** 索引前补齐该页正文图的识别文本；任何失败只降级不抛，页面照常按原文索引。 */
  async ocrPageImages(pageId: string): Promise<PageImageOcrSummary> {
    const sum: PageImageOcrSummary = { requested: 0, hit: 0, empty: 0, failed: 0, declined: 0 };
    if (!env.parser.ocr) return sum;
    let rows: PendingImage[] = [];
    try {
      rows = await this.pendingImages(pageId, Math.max(1, env.parser.ocrMaxImages));
    } catch (err) {
      this.log.warn(`正文图清单读取失败 page=${pageId}: ${String(err)}`);
      return sum;
    }
    sum.requested = rows.length;
    if (!rows.length) return sum;

    const items: OcrBatchItem[] = [];
    for (const r of rows) {
      if (Number(r.size) > MAX_OCR_IMAGE_BYTES) {
        await this.record(r.object_id, "", 0, "error", "TOO_LARGE").catch(() => undefined);
        sum.declined += 1;
        continue;
      }
      try {
        items.push({ id: r.object_id, body: await this.storage.get(r.storage_key), format: ParserService.formatOf(r.mime, r.storage_key) });
      } catch {
        await this.record(r.object_id, "", 0, "error", "OBJECT_MISSING").catch(() => undefined);
        sum.declined += 1;
      }
    }
    if (!items.length) return sum;

    let results;
    try {
      results = await this.parser.ocrBatch(items);
    } catch (err) {
      const code = err instanceof ParseTerminalError ? err.code : "OCR_BATCH_THROW";
      this.log.warn(`内联识别未跑成 page=${pageId} code=${code}: ${String(err).slice(0, 200)}`);
      sum.note = `图内文字识别跳过（${code}）`;
      return sum;
    }
    for (const res of results) {
      if (res.error) {
        await this.record(res.id, "", 0, "error", res.error.slice(0, 160)).catch(() => undefined);
        sum.failed += 1;
        continue;
      }
      const chars = res.text.trim().length;
      await this.record(res.id, res.text, chars, chars ? "ok" : "empty", null).catch(() => undefined);
      if (chars) sum.hit += 1;
      else sum.empty += 1;
    }
    this.log.log(`正文图识别 page=${pageId} 待识=${sum.requested} 命中=${sum.hit} 空=${sum.empty} 失败=${sum.failed} 跳过=${sum.declined}`);
    return sum;
  }

  private record(objectId: string, text: string, chars: number, status: "ok" | "empty" | "error", note: string | null) {
    return this.prisma.$executeRaw`
      INSERT INTO object_ocr (object_id, engine, text, chars, status, note)
      VALUES (${objectId}::uuid, ${OCR_INLINE_ENGINE}, ${text}, ${chars}, ${status}, ${note})
      ON CONFLICT (object_id, engine) DO UPDATE SET
        text = EXCLUDED.text, chars = EXCLUDED.chars, status = EXCLUDED.status,
        note = EXCLUDED.note, updated_at = now()`;
  }
}
