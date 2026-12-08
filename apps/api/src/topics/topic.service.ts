import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { embedTexts, uuidv7, type TopicJobData } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { ModelGatewayService, type ResolvedRoute } from "../model/model-gateway.service";
import { TopicProducer } from "./topic.producer";
import { TopicExtractor, type ExtractedTopic } from "./topic-extractor";
import type { KnowledgeChunk } from "../knowledge/knowledge-extractor";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
/** 派发租约：一批 6 页在 27B 上实测 6~10 分钟，给到 5 倍余量；Worker 崩溃后由对账回收。 */
const DISPATCH_LEASE_SEC = 30 * 60;
/** 单批 LLM 预算：到点即中断剩余页面，脏行留着下一轮再抽，不把 Worker 钉在一条长批上。 */
const BATCH_DEADLINE_MS = 25 * 60 * 1000;

interface DirtyFingerprint {
  page_revision: number;
  index_version: number;
  content_hash: string;
}

interface PageRow extends DirtyFingerprint {
  id: string;
  space_id: string;
  deleted_at: Date | null;
  title: string | null;
}

/**
 * L1 话题层写入方：脏页派发 → 逐页抽取 → 话题/文档落库 → 整空间重算边与合并候选。
 * 边每次全量重算（话题层只有本服务写），顺带保证 support_docs 里没有悬挂页号。
 */
@Injectable()
export class TopicService {
  private readonly log = new Logger(TopicService.name);
  private spaceCursor = ZERO_UUID;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: ModelGatewayService,
    private readonly producer: TopicProducer,
  ) {}

  async process(job: TopicJobData): Promise<{ pages: number; topics: number; failed: number; edges: number }> {
    if (!env.topics.enabled) return { pages: 0, topics: 0, failed: 0, edges: 0 };
    const route = await this.gateway.resolve("space", job.spaceId, "knowledge_extract", { spaceIds: [job.spaceId] });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), BATCH_DEADLINE_MS);
    let pages = 0;
    let topics = 0;
    let failed = 0;
    try {
      for (const pageId of job.pageIds) {
        if (ctrl.signal.aborted) {
          await this.release(pageId);
          continue;
        }
        try {
          topics += await this.extractPage(job.spaceId, pageId, route, ctrl.signal);
          pages++;
        } catch (err) {
          failed++;
          await this.backoff(pageId);
          this.log.warn(`话题抽取失败 page=${pageId}: ${String(err)}`);
        }
      }
    } finally {
      clearTimeout(timer);
    }
    const edges = await this.rebuild(job.spaceId);
    this.log.log(`话题批次完成 space=${job.spaceId} batch=${job.batch} pages=${pages} topics=${topics} failed=${failed} edges=${edges}`);
    return { pages, topics, failed, edges };
  }

  /** 逐页抽取：按当前正文快照抽取，落库后消费脏行（种子指纹过期时改写为当前指纹，不留僵尸行）。 */
  private async extractPage(spaceId: string, pageId: string, route: ResolvedRoute, signal: AbortSignal): Promise<number> {
    const rows = await this.prisma.$queryRaw<PageRow[]>`
      SELECT p.id, p.space_id, p.revision AS page_revision, p.index_version, p.deleted_at,
             encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex') AS content_hash,
             (SELECT c.title FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version
               ORDER BY c.ordinal LIMIT 1) AS title
        FROM pages p WHERE p.id = ${pageId}::uuid`;
    const page = rows[0];
    if (!page || page.deleted_at || page.space_id !== spaceId) {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM kg_topic_docs WHERE page_id = ${pageId}::uuid`;
        await tx.$executeRaw`DELETE FROM kg_topic_dirty_pages WHERE page_id = ${pageId}::uuid`;
      });
      return 0;
    }
    const chunks = await this.prisma.chunk.findMany({
      where: { pageId, indexVersion: page.index_version },
      orderBy: { ordinal: "asc" },
    });
    if (!chunks.length) {
      await this.consume(pageId, page);
      return 0;
    }
    const prepared: KnowledgeChunk[] = chunks.map((c) => ({
      id: c.id,
      ordinal: c.ordinal,
      title: c.title,
      headingPath: c.headingPath,
      text: c.text,
      tokenCount: c.tokenCount,
      anchor: (c.anchor ?? {}) as Record<string, unknown>,
    }));
    const result = await new TopicExtractor(route).extract(page.title ?? pageId, prepared, signal);
    const vectors = await this.embedNames(result.topics, page.id);
    await this.persistPage(spaceId, pageId, page, result.topics, vectors);
    return result.topics.length;
  }

  /** 只给「本空间还没有的新话题名」做嵌入；已有行保留旧向量，避免每次编辑都重写。 */
  private async embedNames(topics: ExtractedTopic[], pageId: string): Promise<{ vectors: Map<string, number[]>; model: string | null }> {
    if (!topics.length) return { vectors: new Map(), model: null };
    const wanted = topics.map((t) => t.normalizedName);
    const existing = await this.prisma.$queryRaw<{ normalized_name: string; level: string }[]>`
      SELECT normalized_name, level FROM kg_topics
       WHERE space_id = (SELECT space_id FROM pages WHERE id = ${pageId}::uuid)
         AND status = 'active' AND embedding IS NOT NULL
         AND normalized_name IN (${Prisma.join(wanted)})`;
    const have = new Set(existing.map((r) => `${r.level}\u0000${r.normalized_name}`));
    const missing = topics.filter((t) => !have.has(`${t.level}\u0000${t.normalizedName}`));
    if (!missing.length) return { vectors: new Map(), model: null };
    try {
      const route = await this.gateway.resolve("global", "", "embedding");
      const vectors = await embedTexts(missing.map((t) => `${t.name}。${t.definition}`), {
        baseUrl: route.baseUrl,
        fallbackBaseUrl: env.embed.fallbackBaseUrl,
        model: route.model,
        dim: env.embed.dim,
        timeoutMs: env.embed.indexTimeoutMs,
      });
      const map = new Map<string, number[]>();
      missing.forEach((t, i) => {
        const v = vectors[i];
        if (v?.length === env.embed.dim) map.set(`${t.level}\u0000${t.normalizedName}`, v);
      });
      return { vectors: map, model: route.model };
    } catch (err) {
      // 嵌入不可用不阻塞话题落库：边照算，K4 的跨级判据（cos≥0.80）等向量补上后自然生效。
      this.log.warn(`话题嵌入失败 page=${pageId}: ${String(err)}`);
      return { vectors: new Map(), model: null };
    }
  }

  private async persistPage(
    spaceId: string,
    pageId: string,
    page: DirtyFingerprint,
    topics: ExtractedTopic[],
    embedded: { vectors: Map<string, number[]>; model: string | null },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const touched: string[] = [];
      for (const t of topics) {
        const vector = embedded.vectors.get(`${t.level}\u0000${t.normalizedName}`);
        const vecSql = vector ? Prisma.sql`${`[${vector.join(",")}]`}::vector` : Prisma.sql`NULL::vector`;
        const created = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO kg_topics (id, space_id, name, normalized_name, level, description, aliases, embed_model, embedding, updated_at)
          VALUES (${uuidv7()}::uuid, ${spaceId}::uuid, ${t.name}, ${t.normalizedName}, ${t.level}, ${t.definition},
                  ${t.aliases}::text[], ${embedded.model}, ${vecSql}, now())
          ON CONFLICT (space_id, normalized_name, level) WHERE status = 'active' DO UPDATE SET
            name = EXCLUDED.name,
            description = CASE WHEN EXCLUDED.description <> '' THEN EXCLUDED.description ELSE kg_topics.description END,
            aliases = CASE WHEN EXCLUDED.aliases = '{}'::text[] THEN kg_topics.aliases
                           ELSE (SELECT ARRAY(SELECT DISTINCT u FROM unnest(kg_topics.aliases || EXCLUDED.aliases) u WHERE u <> '')) END,
            embed_model = COALESCE(kg_topics.embed_model, EXCLUDED.embed_model),
            embedding = COALESCE(kg_topics.embedding, EXCLUDED.embedding),
            updated_at = now()
          RETURNING id`;
        const topicId = created[0]?.id;
        if (!topicId) continue;
        touched.push(topicId);
        await tx.$executeRaw`
          INSERT INTO kg_topic_docs (topic_id, page_id, core, mentions, chunk_ids, updated_at)
          VALUES (${topicId}::uuid, ${pageId}::uuid, ${t.core}, ${Math.max(1, t.chunkIds.length)}, ${t.chunkIds}::uuid[], now())
          ON CONFLICT (topic_id, page_id) DO UPDATE SET
            core = EXCLUDED.core, mentions = EXCLUDED.mentions, chunk_ids = EXCLUDED.chunk_ids, updated_at = now()`;
      }
      await this.consume(pageId, page, tx);
      await this.refreshCounts(tx, spaceId);
    });
  }

  private async refreshCounts(tx: Prisma.TransactionClient, spaceId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE kg_topics t SET doc_count = COALESCE(s.n, 0)
        FROM (
          SELECT d.topic_id, count(*)::int AS n
            FROM kg_topic_docs d JOIN pages p ON p.id = d.page_id AND p.deleted_at IS NULL
           GROUP BY d.topic_id
        ) s
       WHERE s.topic_id = t.id AND t.space_id = ${spaceId}::uuid`;
  }

  /** 整空间重算：清孤儿话题 → 刷新 doc_count → 三类边全量重建 → 合并候选。 */
  async rebuild(spaceId: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        DELETE FROM kg_topics t
         WHERE t.space_id = ${spaceId}::uuid AND t.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM kg_topic_docs d WHERE d.topic_id = t.id)`;
      await this.refreshCounts(tx, spaceId);
      await tx.$executeRaw`DELETE FROM kg_topic_edges WHERE space_id = ${spaceId}::uuid`;

      const minDocs = Math.max(2, env.topics.normalizedMinDocs);
      const pairSql = Prisma.sql`
        WITH d AS (
          SELECT x.topic_id AS src, y.topic_id AS dst, x.page_id,
                 (SELECT count(*) FROM unnest(x.chunk_ids) c WHERE c = ANY(y.chunk_ids)) AS shared
            FROM kg_topic_docs x
            JOIN kg_topic_docs y ON y.page_id = x.page_id AND y.topic_id > x.topic_id
            JOIN pages p ON p.id = x.page_id AND p.space_id = ${spaceId}::uuid AND p.deleted_at IS NULL
            JOIN kg_topics ts ON ts.id = x.topic_id AND ts.status = 'active'
            JOIN kg_topics td ON td.id = y.topic_id AND td.status = 'active'
        ), a AS (
          SELECT src, dst,
                 sum(shared) AS blocks,
                 count(*) FILTER (WHERE shared > 0) AS co_docs,
                 array_agg(DISTINCT page_id) FILTER (WHERE shared > 0) AS co_pages,
                 count(*) FILTER (WHERE shared = 0) AS plain_docs,
                 array_agg(DISTINCT page_id) FILTER (WHERE shared = 0) AS plain_pages
            FROM d GROUP BY src, dst
        )
        INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight, via, support_docs, evidence, computed_at)
        SELECT gen_random_uuid(), ${spaceId}::uuid, src, dst, 'cooccur', blocks::double precision, '{}'::text[], co_pages,
               jsonb_build_object('docs', co_docs, 'blocks', blocks), now()
          FROM a WHERE co_docs >= 1
        UNION ALL
        SELECT gen_random_uuid(), ${spaceId}::uuid, src, dst, 'normalized', plain_docs::double precision, '{}'::text[], plain_pages,
               jsonb_build_object('docs', plain_docs), now()
          FROM a WHERE plain_docs >= ${minDocs}`;
      await tx.$executeRaw(pairSql);

      // link 边：两端话题所在文档之间存在显式 [[双链]]，支持文档取引用对被链到的话题。
      await tx.$executeRaw`
        WITH l AS (
          SELECT least(lt.topic_id, rt.topic_id) AS src, greatest(lt.topic_id, rt.topic_id) AS dst,
                 e.src_page_id, e.dst_page_id
            FROM page_edges e
            JOIN kg_topic_docs lt ON lt.page_id = e.src_page_id
            JOIN kg_topic_docs rt ON rt.page_id = e.dst_page_id
            JOIN pages sp ON sp.id = e.src_page_id AND sp.space_id = ${spaceId}::uuid AND sp.deleted_at IS NULL
            JOIN pages dp ON dp.id = e.dst_page_id AND dp.deleted_at IS NULL
           WHERE e.kind = 'link' AND lt.topic_id <> rt.topic_id
        ), g AS (
          SELECT src, dst, count(*)::int AS refs, array_agg(DISTINCT src_page_id) AS sp, array_agg(DISTINCT dst_page_id) AS dp
            FROM l GROUP BY src, dst
        )
        INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight, via, support_docs, evidence, computed_at)
        SELECT gen_random_uuid(), ${spaceId}::uuid, src, dst, 'link', refs::double precision, '{}'::text[],
               (SELECT ARRAY(SELECT DISTINCT u FROM unnest(array_cat(sp, dp)) u)),
               jsonb_build_object('refs', refs), now()
          FROM g`;

      const merged = await this.markMergeCandidates(tx, spaceId);
      const rows = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_edges WHERE space_id = ${spaceId}::uuid`;
      const edges = rows[0]?.n ?? 0;
      if (merged) this.log.log(`话题合并候选 space=${spaceId} 新增 ${merged} 对（待人工确认）`);
      return edges;
    });
  }

  /** 同层级、归一名不同、cos≥阈值的两个 active 话题 → 只写 merged_into 当候选，状态仍是 active。 */
  private async markMergeCandidates(tx: Prisma.TransactionClient, spaceId: string): Promise<number> {
    const pairs = await tx.$queryRaw<{ src: string; dst: string; src_docs: number; dst_docs: number }[]>`
      SELECT a.id AS src, b.id AS dst, a.doc_count AS src_docs, b.doc_count AS dst_docs
        FROM kg_topics a JOIN kg_topics b ON b.space_id = a.space_id AND b.id > a.id AND b.level = a.level
       WHERE a.space_id = ${spaceId}::uuid AND a.status = 'active' AND a.merged_into IS NULL
         AND b.status = 'active' AND b.merged_into IS NULL
         AND a.normalized_name <> b.normalized_name
         AND NOT (a.merge_rejected @> jsonb_build_array(b.id::text))
         AND NOT (b.merge_rejected @> jsonb_build_array(a.id::text))
         AND a.embedding IS NOT NULL AND b.embedding IS NOT NULL
         AND 1 - (a.embedding <=> b.embedding) >= ${env.topics.mergeCos}
       ORDER BY a.doc_count DESC, b.doc_count DESC
       LIMIT 100`;
    const taken = new Set<string>();
    let written = 0;
    for (const p of pairs) {
      if (taken.has(p.src) || taken.has(p.dst)) continue;
      const keep = p.src_docs >= p.dst_docs ? p.src : p.dst;
      const drop = keep === p.src ? p.dst : p.src;
      const updated = await tx.$executeRaw`
        UPDATE kg_topics SET merged_into = ${keep}::uuid, updated_at = now()
         WHERE id = ${drop}::uuid AND status = 'active' AND merged_into IS NULL`;
      if (updated) {
        taken.add(drop);
        taken.add(keep);
        written++;
      }
    }
    return written;
  }

  /**
   * 人工确认合并（提案 §4.2）：候选行的文档指针并进保留行，候选置 merged。
   * 撤销不做「反向拆」——文档层证据还在，重抽这几个页面即可按原样长回来，故只保留 confirm/reject 两个动作。
   */
  async confirmMerge(topicId: string): Promise<{ kept: string; spaceId: string; docs: number; edges: number }> {
    const rows = await this.prisma.$queryRaw<{ space_id: string; merged_into: string | null }[]>`
      SELECT space_id, merged_into FROM kg_topics
       WHERE id = ${topicId}::uuid AND status = 'active' AND merged_into IS NOT NULL`;
    const src = rows[0];
    if (!src?.merged_into) throw new NotFoundException("该话题没有待确认的合并候选");
    const kept = src.merged_into;
    const moved = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE kg_topic_docs AS k
           SET core = k.core OR d.core,
               mentions = k.mentions + d.mentions,
               chunk_ids = (SELECT ARRAY(SELECT DISTINCT u FROM unnest(k.chunk_ids || d.chunk_ids) u)),
               updated_at = now()
          FROM kg_topic_docs d
         WHERE d.topic_id = ${topicId}::uuid AND k.topic_id = ${kept}::uuid AND k.page_id = d.page_id`;
      const repointed = await tx.$executeRaw`
        UPDATE kg_topic_docs AS s SET topic_id = ${kept}::uuid, updated_at = now()
         WHERE s.topic_id = ${topicId}::uuid
           AND NOT EXISTS (SELECT 1 FROM kg_topic_docs k WHERE k.topic_id = ${kept}::uuid AND k.page_id = s.page_id)`;
      await tx.$executeRaw`
        UPDATE kg_topics SET aliases = (SELECT ARRAY(SELECT DISTINCT u FROM unnest(aliases || (SELECT aliases FROM kg_topics WHERE id = ${topicId}::uuid)) u WHERE u <> ''))
         WHERE id = ${kept}::uuid`;
      await tx.$executeRaw`
        UPDATE kg_topics SET status = 'merged', doc_count = 0, updated_at = now() WHERE id = ${topicId}::uuid`;
      await this.refreshCounts(tx, src.space_id);
      return repointed;
    });
    const edges = await this.rebuild(src.space_id);
    this.log.log(`话题合并已确认 ${topicId} → ${kept}（并文档 ${moved} 条，边 ${edges}）`);
    return { kept, spaceId: src.space_id, docs: moved, edges };
  }

  /** 人工否决：记下对端 id，后续重算不再提同一对。 */
  async rejectMerge(topicId: string): Promise<{ spaceId: string }> {
    const rows = await this.prisma.$queryRaw<{ space_id: string; merged_into: string | null }[]>`
      SELECT space_id, merged_into FROM kg_topics WHERE id = ${topicId}::uuid AND status = 'active' AND merged_into IS NOT NULL`;
    const src = rows[0];
    if (!src?.merged_into) throw new NotFoundException("该话题没有待确认的合并候选");
    await this.prisma.$executeRaw`
      UPDATE kg_topics t
         SET merge_rejected = COALESCE((SELECT jsonb_agg(DISTINCT v)
                                           FROM jsonb_array_elements_text(t.merge_rejected || to_jsonb(t.merged_into::text)) AS v), '[]'::jsonb),
             merged_into = NULL, updated_at = now()
       WHERE t.id = ${topicId}::uuid`;
    await this.rebuild(src.space_id);
    return { spaceId: src.space_id };
  }

  /** 手工全量重算边（不改话题内容）：话题表被外部修过、或 Worker 停机期间漏算时用。 */
  async rebuildAll(): Promise<{ spaces: number; edges: number }> {
    const spaces = await this.prisma.$queryRaw<{ space_id: string }[]>`
      SELECT DISTINCT space_id FROM kg_topics WHERE status = 'active' ORDER BY space_id`;
    let edges = 0;
    for (const row of spaces) edges += await this.rebuild(row.space_id);
    return { spaces: spaces.length, edges };
  }

  /** 手工把某空间的脏行恢复成「立即可派」：全量重跑与补抽都走这里，不另建任务表。 */
  async requestSpace(spaceId: string): Promise<{ pages: number }> {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>`
      UPDATE kg_topic_dirty_pages
         SET attempts = 0, next_attempt_at = NULL, dirty_at = now()
       WHERE space_id = ${spaceId}::uuid
      RETURNING page_id`;
    return { pages: rows.length };
  }

  /**
   * 全量补抽：给「在册且从未挂过脏」的页面补一行。
   * 镜像触发器只在知识层脏行指纹推进时写入，而知识层抽取成功后会把脏行删掉——
   * 话题层上线之前就已抽完的页面永远不会再出现在知识脏表里，只靠触发器等于永久漏抽。
   * 指纹按 consume 的口径取（p.revision + 当前正文哈希），否则抽成功也删不掉这行。
   */
  async backfill(opts?: { spaceId?: string }): Promise<{ pages: number }> {
    const rows = await this.prisma.$queryRaw<{ n: number }[]>`
      WITH seed AS (
        INSERT INTO kg_topic_dirty_pages
          (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
        SELECT p.id, p.space_id, p.revision, p.index_version,
               encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex'), 'backfill', 0, NULL, now()
          FROM pages p
         WHERE p.deleted_at IS NULL AND p.index_version IS NOT NULL
           AND (${opts?.spaceId ?? null}::uuid IS NULL OR p.space_id = ${opts?.spaceId ?? null}::uuid)
           AND NOT EXISTS (SELECT 1 FROM kg_topic_dirty_pages d WHERE d.page_id = p.id)
        ON CONFLICT (page_id) DO NOTHING
        RETURNING 1
      )
      SELECT count(*)::int AS n FROM seed`;
    const pages = rows[0]?.n ?? 0;
    this.log.log(`话题补抽播种 pages=${pages}`);
    return { pages };
  }

  /**
   * 消费脏行：指纹一致即删；不一致说明种下的指纹已过期（补抽行、停手行常见），
   * 把这行刷成刚抽完的指纹并清零 attempts，下一轮照常消费——留着过期行只会反复烧 attempts 直到停手。
   */
  private async consume(
    pageId: string,
    page: DirtyFingerprint,
    exec: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const gone = await exec.$executeRaw`
      DELETE FROM kg_topic_dirty_pages
       WHERE page_id = ${pageId}::uuid AND page_revision = ${page.page_revision}
         AND index_version = ${page.index_version} AND content_hash = ${page.content_hash}::character(64)`;
    if (gone) return;
    await exec.$executeRaw`
      UPDATE kg_topic_dirty_pages
         SET page_revision = ${page.page_revision}, index_version = ${page.index_version},
             content_hash = ${page.content_hash}::character(64), attempts = 0, next_attempt_at = NULL, dirty_at = now()
       WHERE page_id = ${pageId}::uuid`;
  }

  /** 失败退回脏行：按已烧的 attempts 指数退避；烧穿上限则停手等人工（与知识层同口径）。 */
  private async backoff(pageId: string): Promise<void> {
    const maxAttempts = Math.max(1, env.topics.maxAttempts);
    await this.prisma.$executeRaw`
      UPDATE kg_topic_dirty_pages
         SET next_attempt_at = CASE WHEN attempts >= ${maxAttempts} THEN NULL
                                    ELSE now() + make_interval(secs => LEAST(30 * power(2, attempts)::integer, 21600)) END
       WHERE page_id = ${pageId}::uuid`;
  }

  /** 租约内未处理完（超时中断）：立刻回到可派发，不等租约到期。 */
  private async release(pageId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE kg_topic_dirty_pages SET attempts = GREATEST(attempts - 1, 0), next_attempt_at = NULL, dirty_at = now()
       WHERE page_id = ${pageId}::uuid`;
  }

  async reconcile(opts?: { spaceId?: string }): Promise<void> {
    if (!env.topics.enabled) return;
    const maxAttempts = Math.max(1, env.topics.maxAttempts);
    // 认领查询只取活页（下面 JOIN 过滤 deleted_at），所以软删页留下的脏行既派不出去也不会消失：
    // 探针夹具每跑一次留两条。就地连同 docs 清掉，并重算受影响空间的边——
    // 原本「抽到已删页就删 docs」的收口写在派发之后，被过滤的页永远走不到那里。
    const gone = await this.prisma.$queryRaw<{ page_id: string; space_id: string }[]>`
      SELECT d.page_id, d.space_id FROM kg_topic_dirty_pages d
       WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = d.page_id AND p.deleted_at IS NULL)`;
    if (gone.length) {
      const ids = gone.map((g) => g.page_id);
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM kg_topic_docs WHERE page_id = ANY(${ids}::uuid[])`;
        await tx.$executeRaw`DELETE FROM kg_topic_dirty_pages WHERE page_id = ANY(${ids}::uuid[])`;
      });
      for (const spaceId of [...new Set(gone.map((g) => g.space_id))]) {
        await this.rebuild(spaceId).catch((err) => this.log.warn(`无主脏行清理后重算边失败 space=${spaceId}: ${String(err)}`));
      }
      this.log.log(`清理 ${gone.length} 条无主话题脏行（页已删除）`);
    }
    const scoped = opts?.spaceId ?? null;
    const spaces = await this.prisma.$queryRaw<{ space_id: string; page_ids: string[] }[]>`
      WITH ranked AS (
        SELECT d.page_id, d.space_id, d.dirty_at,
               row_number() OVER (PARTITION BY d.space_id ORDER BY d.dirty_at, d.page_id) AS rn
          FROM kg_topic_dirty_pages d
          JOIN pages p ON p.id = d.page_id AND p.deleted_at IS NULL
         WHERE (${scoped}::uuid IS NULL OR d.space_id = ${scoped}::uuid)
           -- 游标只服务全局扫描：指定空间时必须放行自己，否则 scoped 重跑永远派不出任务（space_id > 自己不成立）
           AND (${scoped}::uuid IS NOT NULL OR d.space_id > ${this.spaceCursor}::uuid)
           AND d.attempts < ${maxAttempts}
           AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())
           -- 索引还没追上修订就先不抽；超 15 分钟仍未索引完则放行（与 K0 同口径，别把 attempts 烧光）
           AND NOT (p.indexed_revision <> p.revision AND d.dirty_at > now() - interval '15 minutes')
      )
      SELECT space_id, array_agg(page_id ORDER BY dirty_at, page_id) AS page_ids
        FROM ranked WHERE rn <= ${env.topics.batchPages}
       GROUP BY space_id ORDER BY space_id LIMIT 4`;
    if (!scoped) this.spaceCursor = spaces.length ? spaces[spaces.length - 1]!.space_id : ZERO_UUID;
    for (const row of spaces) {
      const claimed = await this.prisma.$queryRaw<{ attempts: number }[]>`
        UPDATE kg_topic_dirty_pages
           SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => ${DISPATCH_LEASE_SEC})
         WHERE page_id = ANY(${row.page_ids}::uuid[]) AND attempts < ${maxAttempts}
        RETURNING attempts`;
      if (!claimed.length) continue;
      const batch = Math.max(...claimed.map((c) => c.attempts));
      await this.producer.enqueue({ spaceId: row.space_id, pageIds: row.page_ids, batch, attempt: batch }).catch(async (err) => {
        this.log.warn(`话题任务入队失败 space=${row.space_id}: ${String(err)}`);
        await this.prisma.$executeRaw`
          UPDATE kg_topic_dirty_pages SET attempts = attempts - 1, next_attempt_at = NULL
           WHERE page_id = ANY(${row.page_ids}::uuid[])`;
      });
      this.log.log(`话题派发 space=${row.space_id} pages=${row.page_ids.length} batch=${batch}`);
    }
  }
}
