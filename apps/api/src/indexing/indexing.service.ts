import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  chunkFilePages,
  chunkMarkdown,
  embedTexts,
  estimateTokens,
  OCR_INLINE_ENGINE,
  uuidv7,
  type ChunkDraft,
} from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { ModelGatewayService } from "../model/model-gateway.service";
import { NotificationsService } from "../notifications/notifications.service";
import { stsEncode, type StsClientConfig } from "../common/sts.client";

/** 一页可用的正文图识别文本（object_ocr 的投影）。 */
export interface ImageOcrText {
  objectId: string;
  text: string;
}

/** 一次索引结果：供冒烟与 Worker 回执使用。 */
export interface IndexResult {
  pageId: string;
  indexVersion: number;
  chunks: number;
  embedded: number;
  model: string;
  /** 写入 sts_tokens 的块数；STS 关闭或编码降级时为 0。 */
  stsEncoded: number;
}

/**
 * 把页面的 Markdown 内容分块、嵌入并索引：先在暂存版本（当前版本+1）写全新块，
 * 全部就绪后一次性翻转 pages.index_version，再清理更旧版本。
 * 因此重建期间旧索引持续可检索，不存在"先删后插"的空窗（验收 7.7 第 9 行）。
 * 分块/嵌入复用 @kh/shared 纯函数，整体迁移到解析 Worker 时逻辑不变，仅由入队触发。
 */
@Injectable()
export class IndexingService {
  private readonly log = new Logger(IndexingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: ModelGatewayService,
    private readonly notifications: NotificationsService,
  ) {}

  async indexPage(pageId: string, opts?: { embedModel?: string }): Promise<IndexResult> {
    const page = await this.prisma.page.findUnique({ where: { id: pageId } });
    if (!page) throw new Error(`页面不存在: ${pageId}`);
    const serving = page.indexVersion;
    // 当前版本有在服务的块 → 写入新版本，完成后再翻转；首建直接落当前版本。
    const live = await this.prisma.$executeRaw`
      SELECT 1 FROM chunks WHERE page_id = ${pageId}::uuid AND index_version = ${serving} LIMIT 1`;
    const target = live > 0 ? serving + 1 : serving;
    const drafts = this.draftsFor(page, await this.imageTexts(pageId));
    if (!drafts.length) {
      await this.prisma.$transaction(async (tx) => {
        const flipped = await tx.$executeRaw`
          UPDATE pages
             SET index_version = ${target}, indexed_revision = revision,
                 indexed_content_hash = encode(sha256(convert_to(content::text, 'UTF8')), 'hex')
           WHERE id = ${pageId}::uuid AND index_version = ${serving} AND revision = ${page.revision}
             AND deleted_at IS NULL`;
        if (flipped !== 1) throw new Error(`索引版本切换冲突 page=${pageId} ${serving}→${target}`);
        await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${page.spaceId}::uuid`;
        await tx.$executeRaw`
          UPDATE message_citations SET chunk_id = NULL, index_version = ${target}, status = 'stale'
           WHERE page_id = ${pageId}::uuid AND status IN ('ok','stale')`;
        await tx.$executeRaw`DELETE FROM chunks c WHERE c.page_id = ${pageId}::uuid AND c.index_version < ${target}
          AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.chunk_id = c.id)`;
        await tx.$executeRaw`
          INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, dirty_at)
          SELECT id, space_id, indexed_revision, index_version, indexed_content_hash, 'indexed', now()
            FROM pages WHERE id = ${pageId}::uuid
          ON CONFLICT (page_id) DO UPDATE SET
            space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
            index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash,
            reason = EXCLUDED.reason, attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
      });
      return { pageId, indexVersion: target, chunks: 0, embedded: 0, model: opts?.embedModel ?? "none", stsEncoded: 0 };
    }

    // 逐任务过门禁：不缓存 resolve，运行期停用 Provider 才能被下一次尝试观测到。
    const route = await this.gateway.resolve("global", "", "embedding");
    const model = opts?.embedModel ?? route.model;

    // 嵌入是慢 IO，置于事务外，避免长时间持锁。
    const vectors = await embedTexts(drafts.map((d) => d.text), {
      baseUrl: route.baseUrl,
      fallbackBaseUrl: env.embed.fallbackBaseUrl,
      model,
      dim: env.embed.dim,
      timeoutMs: env.embed.indexTimeoutMs,
    }).catch((err: unknown) => {
      this.log.warn(`嵌入失败 page=${pageId}：${String(err)}`);
      throw err;
    });

    // STS tokens 为可选增强：仅开启时编码；失败只告警降级（无 token 的块被 STS 召回路自然排除），
    // 不阻塞索引。与 scripts/encode-sts-gold.ts 同口径：只编码有嵌入的块，单批 ≤64。
    let stsTokens: ({ tokenBytes: Buffer; tokenCount: number } | undefined)[] | undefined;
    if (env.sts.enabled) {
      const slots: ({ tokenBytes: Buffer; tokenCount: number } | undefined)[] = new Array(drafts.length).fill(undefined);
      try {
        const cfg = this.stsConfig();
        const idx = drafts.map((_, i) => i).filter((i) => vectors[i]);
        for (let start = 0; start < idx.length; start += 64) {
          const batch = idx.slice(start, start + 64);
          const encoded = await stsEncode(batch.map((i) => drafts[i]!.text), cfg, env.sts.encodeTimeoutMs);
          batch.forEach((di, j) => { slots[di] = encoded[j]; });
        }
        stsTokens = slots;
      } catch (err) {
        this.log.warn(`STS 编码失败 page=${pageId}，降级为无 token 索引：${String(err)}`);
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // 幂等：先删同版本旧行（重复索引/重放）。
      await tx.$executeRaw`DELETE FROM chunks WHERE page_id = ${pageId}::uuid AND index_version = ${target}`;
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i]!;
        const vec = vectors[i];
        const id = uuidv7();
        const toks = stsTokens?.[i];
        const stsCols = toks ? Prisma.sql`, sts_tokens, sts_token_count` : Prisma.empty;
        const stsVals = toks ? Prisma.sql`, ${toks.tokenBytes}, ${toks.tokenCount}` : Prisma.empty;
        if (vec) {
          const lit = `[${vec.join(",")}]`;
          await tx.$executeRaw`
            INSERT INTO chunks (id, page_id, ordinal, index_version, title, heading_path, text, token_count, anchor, embedding, embed_model${stsCols})
            VALUES (${id}::uuid, ${pageId}::uuid, ${d.ordinal}, ${target}, ${d.title}, ${d.headingPath}, ${d.text}, ${d.tokenCount},
                    ${JSON.stringify(d.anchor)}::jsonb, ${lit}::vector, ${model}${stsVals})`;
        } else {
          await tx.$executeRaw`
            INSERT INTO chunks (id, page_id, ordinal, index_version, title, heading_path, text, token_count, anchor, embed_model${stsCols})
            VALUES (${id}::uuid, ${pageId}::uuid, ${d.ordinal}, ${target}, ${d.title}, ${d.headingPath}, ${d.text}, ${d.tokenCount},
                    ${JSON.stringify(d.anchor)}::jsonb, ${model}${stsVals})`;
        }
      }
      // 原子切换：新版本块全部就绪后，指针一次性翻转（并发变更则冲突重试，避免半新半旧）。
      const flipped = await tx.$executeRaw`
        UPDATE pages
           SET index_version = ${target},
               indexed_revision = revision,
               indexed_content_hash = encode(sha256(convert_to(content::text, 'UTF8')), 'hex')
         WHERE id = ${pageId}::uuid AND index_version = ${serving} AND revision = ${page.revision}
           AND deleted_at IS NULL`;
      if (flipped !== 1) throw new Error(`索引版本切换冲突 page=${pageId} ${serving}→${target}`);
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${page.spaceId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, dirty_at)
        SELECT id, space_id, indexed_revision, index_version, indexed_content_hash, 'indexed', now()
          FROM pages WHERE id = ${pageId}::uuid
        ON CONFLICT (page_id) DO UPDATE SET
          space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
          index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash,
          reason = EXCLUDED.reason, attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
      // 翻转事务内重验引用（设计 6.4.1）：旧版本稍后即被 prune，事后匹配永不可达。
      await tx.$executeRaw`
        UPDATE message_citations mc
           SET chunk_id = (
                 SELECT c.id FROM chunks c
                  WHERE c.page_id = ${pageId}::uuid AND c.index_version = ${target} AND c.ordinal = mc.ordinal
               ),
               index_version = ${target},
               status = CASE WHEN EXISTS (
                 SELECT 1 FROM chunks c
                  WHERE c.page_id = ${pageId}::uuid AND c.index_version = ${target} AND c.ordinal = mc.ordinal
                    AND COALESCE(c.anchor, '{}'::jsonb) = COALESCE(mc.anchor, '{}'::jsonb)
               ) THEN 'ok' ELSE 'stale' END
         WHERE mc.page_id = ${pageId}::uuid AND mc.status IN ('ok','stale')`;
      // 切换就绪后清理更旧版本。
      await tx.$executeRaw`DELETE FROM chunks c WHERE c.page_id = ${pageId}::uuid AND c.index_version < ${target}
          AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.chunk_id = c.id)`;
    });

    return {
      pageId, indexVersion: target, chunks: drafts.length, embedded: vectors.length, model,
      stsEncoded: stsTokens?.filter(Boolean).length ?? 0,
    };
  }

  /** STS sidecar 客户端配置（与 SearchService.stsConfig 同口径，走 env 的 host 地址）。 */
  private stsConfig(): StsClientConfig {
    return {
      baseUrl: env.sts.baseUrl,
      model: env.sts.model,
      revision: env.sts.revision,
      tokenizerHash: env.sts.tokenizerHash,
      providerId: env.sts.providerId,
      dim: env.sts.dim,
      queryTokens: env.sts.queryTokens,
      documentTokens: env.sts.documentTokens,
      queryTimeoutMs: env.sts.queryTimeoutMs,
      scoreTimeoutMs: env.sts.scoreTimeoutMs,
    };
  }

  /**
   * 一页的可索引块 = 正文块 + 正文图识别块。
   * `chunks` 有 `@@unique([pageId, ordinal, indexVersion])`，两个分块器都从 0 起排，
   * 所以图内文字必须**续排** ordinal（撞键会让整次索引事务回滚，页面停在旧版本）。
   */
  private draftsFor(page: { type: string; title: string; content: unknown }, images: ImageOcrText[] = []): ChunkDraft[] {
    const base = this.bodyDrafts(page);
    if (!images.length) return base;
    return [...base, ...this.imageDrafts(page.title, images, base.length)];
  }

  /**
   * 取页面的可索引文本单元（设计 3.3.3）：
   * - 笔记：markdown 按标题/段落分块，锚点为行区间；
   * - 已解析文件页：逐原文单元分块，锚点为 {pageNo, paragraphIndex}；
   * - 文本类上传：上传时已带 content.markdown，直接按笔记同样规则分块；
   * - 未解析/无文本层（扫描件、图片、xlsx）：退化为描述+元数据单块（F-11），
   *   保证"文件存在但正文未抽取"的内容仍可被检索到并回跳到文件页。
   */
  private bodyDrafts(page: { type: string; title: string; content: unknown }): ChunkDraft[] {
    const c = (page.content ?? {}) as Record<string, unknown>;
    if (c.schema !== "file-v1") {
      return chunkMarkdown(this.markdownOf(page.content), { pageTitle: page.title });
    }
    const pages = Array.isArray(c.pages) ? (c.pages as { pageNo?: number; text?: string }[]) : [];
    const drafts = chunkFilePages(
      pages.map((p) => ({ pageNo: p.pageNo, text: p.text ?? "" })),
      { pageTitle: page.title },
    );
    if (drafts.length) return drafts;
    // 文本类上传入库时已带正文，无需解析 Worker 也可索引。
    const md = this.markdownOf(c);
    if (md.trim()) return chunkMarkdown(md, { pageTitle: page.title });
    const desc = this.descriptionChunk(c, page.title);
    return desc ? [desc] : [];
  }

  private descriptionChunk(c: Record<string, unknown>, title: string): ChunkDraft | null {
    const description = typeof c.description === "string" ? c.description.trim() : "";
    const filename = typeof c.filename === "string" && c.filename ? c.filename : title;
    const mime = typeof c.mime === "string" ? c.mime : "unknown";
    const size = typeof c.size === "number" ? c.size : 0;
    if (!description && !filename) return null;
    const text = [description, `文件名：${filename}`, `类型：${mime}`, `大小：${size} 字节`]
      .filter(Boolean)
      .join("\n");
    return {
      ordinal: 0,
      title,
      headingPath: "",
      text,
      tokenCount: estimateTokens(text),
      anchor: {},
    };
  }

  /**
   * 该页正文图的识别文本（由 ImageOcrService 按对象写入 `object_ocr`）。
   * 只取 `status='ok'`：空图与识别失败不进索引，否则一堆「图内文字」空块会稀释倒排与向量召回。
   */
  private async imageTexts(pageId: string): Promise<ImageOcrText[]> {
    if (!env.parser.ocr) return [];
    try {
      const rows = await this.prisma.$queryRaw<{ object_id: string; text: string }[]>`
        SELECT po.object_id, t.text
          FROM page_objects po
          JOIN object_ocr t ON t.object_id = po.object_id
           AND t.engine = ${OCR_INLINE_ENGINE} AND t.status = 'ok'
         WHERE po.page_id = ${pageId}::uuid AND po.role = 'attachment'
         ORDER BY po.created_at, po.object_id`;
      return rows.map((r) => ({ objectId: r.object_id, text: r.text }));
    } catch (err) {
      this.log.warn(`正文图识别文本读取失败 page=${pageId}: ${String(err)}`);
      return [];
    }
  }

  /** 图内文字块：沿用与正文同样的 512 token 契约分块，锚点带上来源对象，引用回跳能指到那张图。 */
  private imageDrafts(pageTitle: string, images: ImageOcrText[], startOrdinal: number): ChunkDraft[] {
    const out: ChunkDraft[] = [];
    for (const img of images) {
      const body = img.text.trim();
      if (!body) continue;
      for (const draft of chunkMarkdown(`图内文字（${img.objectId.slice(0, 8)}）\n\n${body}`, { pageTitle })) {
        out.push({
          ...draft,
          ordinal: startOrdinal + out.length,
          anchor: { ...draft.anchor, objectId: img.objectId },
        });
      }
    }
    return out;
  }

  /** 删除页面的全部索引块（软删除/重建前调用）。 */
  async removeIndex(pageId: string): Promise<void> {
    await this.prisma.$executeRaw`DELETE FROM chunks WHERE page_id = ${pageId}::uuid`;
  }

  /** 索引成功后收口该页面仍在进行的摄取任务（上传/笔记入队均经此置 ready）。 */
  async markJobsReady(pageId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE ingestion_jobs
         SET status = 'ready', finished_at = now(), updated_at = now(),
             error_code = NULL, error_message = NULL
       WHERE page_id = ${pageId}::uuid
         AND status IN ('queued','parsing','chunking','embedding','indexing')`;
  }

  /**
   * 重试耗尽或遇到终端错误后落 failed。errorCode 是设计 3.3.12 的异常码
   * （PASSWORD_PROTECTED/PARSE_TIMEOUT/…），运维据此区分"再传一次"还是"等恢复"。
   */
  async markJobFailed(pageId: string, attemptsMade: number, message: string, errorCode?: string): Promise<void> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE ingestion_jobs
           SET status = 'failed', attempts = ${attemptsMade}, error_message = ${message},
               error_code = ${errorCode ?? null}, finished_at = now(), updated_at = now()
         WHERE page_id = ${pageId}::uuid
           AND status IN ('queued','parsing','chunking','embedding','indexing')`;
      if (updated === 0) return 0;
      await tx.$executeRaw`
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason)
        SELECT id, space_id, revision, index_version,
               encode(sha256(convert_to(content::text, 'UTF8')), 'hex'), 'index_failed'
          FROM pages WHERE id = ${pageId}::uuid
        ON CONFLICT (page_id) DO UPDATE SET space_id = EXCLUDED.space_id, page_revision = EXCLUDED.page_revision,
          index_version = EXCLUDED.index_version, content_hash = EXCLUDED.content_hash, reason = 'index_failed',
          attempts = 0, next_attempt_at = NULL, dirty_at = now()
        WHERE knowledge_dirty_pages.page_revision <= EXCLUDED.page_revision`;
      return updated;
    });
    if (changed === 0) return;
    try {
      const page = await this.prisma.page.findUnique({
        where: { id: pageId },
        select: { title: true, createdBy: true, spaceId: true },
      });
      if (page?.createdBy) {
        await this.notifications.notify(page.createdBy, "job.failed", {
          pageId,
          title: page.title,
          spaceId: page.spaceId,
          errorCode: errorCode ?? "INDEX_FAILED",
          message: message.slice(0, 300),
          summary: `《${page.title}》入库失败：${message.slice(0, 120)}`,
        });
      }
    } catch {
      /* 通知失败不影响任务终态 */
    }
  }

  /**
   * 嵌入服务不可用：任务置 paused，不计入失败重试（设计 5.5 语义）。
   * Worker 侧的健康探活恢复后会自动重放，运维无需手工干预。
   */
  async markJobsPaused(pageId: string, reason: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE ingestion_jobs
         SET status = 'paused', error_code = 'EMBEDDING_UNAVAILABLE', error_message = ${reason}, updated_at = now()
       WHERE page_id = ${pageId}::uuid
         AND status IN ('queued','parsing','chunking','embedding','indexing')`;
  }

  /** 网络层失败或服务端 5xx/429 视为"不可用"，其余（维度不符、数量不符）是真错误。 */
  static isUnavailableError(err: unknown): boolean {
    const msg = err instanceof Error ? `${err.name} ${err.message} ${String((err as Error).cause ?? "")}` : String(err);
    return /fetch failed|Failed to fetch|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|NetworkError|abort|embed HTTP (429|5\d\d)/i.test(msg);
  }

  private markdownOf(content: unknown): string {
    if (content && typeof content === "object" && "markdown" in content) {
      const md = (content as { markdown?: unknown }).markdown;
      return typeof md === "string" ? md : "";
    }
    return "";
  }
}
