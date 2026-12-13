import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { embedTexts, estimateTokens, rerankTexts } from "@kh/shared";
import { stsQuery, stsScore, type StsClientConfig } from "../common/sts.client";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { AclService } from "../pages/acl.service";
import { ModelGatewayService } from "../model/model-gateway.service";
import type { AuthUser } from "../common/auth-context";
import type { SearchQueryDto } from "./dto";
import { parseTimeParam, type PageKind } from "./intent";

/** 检索过滤条件：正文/文件名/向量三路共用同一谓词，保证结果不互相漏。 */
export type SearchFilters = {
  types: string[];
  kinds: PageKind[];
  since?: Date;
  until?: Date;
};

/** kind → 源对象 mime 的 LIKE 模式（全为常量，不拼接用户输入）。 */
const KIND_MIME_PATTERNS: Record<PageKind, string[]> = {
  image: ["image/%"],
  pdf: ["application/pdf"],
  doc: ["application/msword", "%wordprocessingml%", "%opendocument.text%"],
  ppt: ["application/vnd.ms-powerpoint", "%presentationml%", "%opendocument.presentation%"],
  sheet: ["application/vnd.ms-excel", "%spreadsheetml%", "%opendocument.spreadsheet%", "text/csv"],
  text: ["text/%"],
  audio: ["audio/%"],
};

type RowBase = {
  id: string;
  page_id: string;
  ordinal: number;
  text: string;
  anchor: unknown;
  dist?: number;
};
type DenseRow = RowBase & { dist: number };
type SparseRow = RowBase & { score: number };
/** STS 召回路行：dense 近邻池上 MaxSim 打分后的结果，score 为多向量相似度（无 denseSim）。 */
type StsRow = RowBase & { score: number };
/** 知识节点召回路行：节点 → 证据 → 块，score 为节点嵌入相似度；不设 dist，避免污染 denseSim。 */
type KnowledgeRow = RowBase & { score: number };
type SuggestRow = {
  page_id: string;
  space_id: string;
  title: string;
  type: string;
  updated_at: Date;
  prefix_hit: boolean;
};
type PageRow = {
  id: string;
  space_id: string;
  title: string;
  type: string;
  created_at: Date;
  updated_at: Date;
  index_version: number;
  title_hit: boolean;
};

/** 纯过滤浏览（无关键词）时的行：页 + 该页首块。 */
type BrowseRow = {
  page_id: string;
  space_id: string;
  title: string;
  type: string;
  created_at: Date;
  updated_at: Date;
  index_version: number;
  chunk_id: string;
  ordinal: number;
  text: string;
  anchor: unknown;
};

/** 供 RAG 组装上下文与引用落库的块级结果。 */
export type HitBadge = "prefix" | "name" | "title" | "keyword" | "semantic" | "sts" | "knowledge" | "page" | "filter";

export type RagChunk = {
  chunkId: string;
  pageId: string;
  spaceId: string;
  title: string;
  type: string;
  text: string;
  snippet: string;
  anchor: unknown;
  ordinal: number;
  indexVersion: number;
  score: number;
  /** 命中来源：文件名前缀/子串、标题分词、关键词、向量近邻。降级展示与门禁据此判断证据强度。 */
  badges: HitBadge[];
  /** 问句分词在本块（标题+正文）中的加权命中数（长词计 2），降级清单据此判断是否答非所问。 */
  overlap: number;
  /** 当前块的稠密相似度；重排后仅按最终保留块计算无答案信号。 */
  denseSim?: number;
};

export type RagRetrieval = {
  chunks: RagChunk[];
  fusionSize: number;
  degraded?: "embedding_unavailable" | "dense_refetch_skipped";
  /** 重排独立于 embedding 降级状态；unconfigured 表示未配置 rerank 路由。 */
  rerank?: "applied" | "unconfigured" | "failed" | "timeout" | "deadline";
  /** 无答案判定信号；bestRerankScore 仅在实际重排成功时存在。 */
  signal: { bestDenseSim: number | null; strictSparseHits: number; bestRerankScore?: number };
};

type RankedChunk = RagChunk & { updatedAt: Date; createdAt: Date };

type RunResult = {
  items: RankedChunk[];
  fusionSize: number;
  denseHits: number;
  refetched: boolean;
  bestDenseSim: number | null;
  strictSparseHits: number;
  degraded?: "embedding_unavailable" | "dense_refetch_skipped";
};

const TOP_PER_ROUTE = 30;
const RRF_K = 60;
const TITLE_BOOST = 1.2;
const REFETCH_CONCURRENCY = 2;
/**
 * 文件名命中的固定分值：RRF 上限约 2/60≈0.033，取 1 / 0.9 可保证
 * 文件名前缀、文件名子串稳定排在正文命中之前（对齐 suggest 的按名查找语义）。
 */
const NAME_PREFIX_SCORE = 1;
const NAME_CONTAINS_SCORE = 0.9;
/** 问句分词部分覆盖文件名（如"找文件名里带中等负载的文件"）时的分值。 */
const NAME_PARTIAL_SCORE = 0.5;
const NAME_LIMIT = 20;
/** 参与文件名匹配/证据计数的分词上限。 */
const LEXEME_LIMIT = 10;
const NAME_PATTERN_LIMIT = 6;

type NameRow = {
  page_id: string;
  prefix_hit: boolean;
  full_hit: boolean;
  lex_hits: number;
};
type NameChunkRow = {
  id: string;
  page_id: string;
  ordinal: number;
  text: string;
  anchor: unknown;
};

@Injectable()
export class SearchService {
  private readonly log = new Logger(SearchService.name);
  /** 同 query 并发合并，避免重复打 8081。 */
  private readonly inflight = new Map<string, Promise<number[]>>();
  private refetchActive = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly gateway: ModelGatewayService,
  ) {}

  async search(user: AuthUser, dto: SearchQueryDto) {
    const q = normalize(dto.q ?? "");
    const filters = this.filtersOf(dto);
    if (!q && !hasFilters(filters)) throw new BadRequestException("查询关键词与过滤条件不能同时为空");
    const limit = dto.limit ?? 20;
    const offset = parseOffset(dto);
    if (offset + limit > 200) throw new BadRequestException("offset + limit 不得超过 200");

    const visibleSpaces = await this.acl.visibleSpaceIds(user);
    if (visibleSpaces.length === 0) return empty();
    const spaces = dto.spaceIds?.length
      ? visibleSpaces.filter((id) => dto.spaceIds!.includes(id))
      : visibleSpaces;
    if (spaces.length === 0) return empty();

    const started = Date.now();
    const result = await this.run(user, q, spaces, filters, offset, limit);

    this.log.log(
      `search q=${JSON.stringify(q)} user=${user.id} spaces=${spaces.length}/${visibleSpaces.length} ` +
        `types=${filters.types.join("|") || "-"} kinds=${filters.kinds.join("|") || "-"} ` +
        `window=${filters.since ? filters.since.toISOString() : "-"}..${filters.until ? filters.until.toISOString() : "-"} ` +
        `dense=${result.denseHits} refetch=${result.refetched} ` +
        `fusion=${result.fusionSize} degraded=${result.degraded ?? "none"} ms=${Date.now() - started}`,
    );

    const next = offset + limit;
    const hasMore = result.fusionSize > next;
    return {
      items: result.items.map((i) => ({
        pageId: i.pageId,
        spaceId: i.spaceId,
        title: i.title,
        type: i.type,
        snippet: i.snippet,
        anchor: i.anchor,
        score: i.score,
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
        badges: i.badges,
      })),
      nextCursor: hasMore ? String(next) : null,
      hasMore,
      ...(result.degraded ? { degraded: result.degraded } : {}),
    };
  }

  /**
   * RAG 内部召回：与 /search 共用同一套混合检索与 ACL 谓词，
   * 额外返回 chunkId/全文/序号/indexVersion 供组装上下文与引用落库。
   */
  async ragRetrieve(
    user: AuthUser,
    rawQ: string,
    opts?: {
      spaceIds?: string[];
      types?: string[];
      kinds?: PageKind[];
      since?: Date;
      until?: Date;
      limit?: number;
      pageId?: string;
      /** 每篇文档最多取几块进上下文；RAG 缺省 env.rag.chunksPerDoc，/search 清单仍固定每页 1 块。 */
      chunksPerDoc?: number;
    },
  ): Promise<RagRetrieval> {
    const started = Date.now();
    const remaining = () => Math.max(0, env.rag.totalDeadlineMs - (Date.now() - started));
    const q = normalize(rawQ);
    const filters: SearchFilters = {
      types: opts?.types ?? [],
      kinds: opts?.kinds ?? [],
      ...(opts?.since ? { since: opts.since } : {}),
      ...(opts?.until ? { until: opts.until } : {}),
    };
    if (!q && !hasFilters(filters)) throw new BadRequestException("查询关键词与过滤条件不能同时为空");
    const limit = Math.min(Math.max(opts?.limit ?? 8, 1), 20);
    let visibleSpaces: string[];
    try {
      visibleSpaces = await withDeadline(this.acl.visibleSpaceIds(user), remaining(), "ACL");
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return { chunks: [], fusionSize: 0, rerank: "deadline", signal: { bestDenseSim: null, strictSparseHits: 0 } };
      }
      throw err;
    }
    if (visibleSpaces.length === 0) return { chunks: [], fusionSize: 0, signal: { bestDenseSim: null, strictSparseHits: 0 } };
    const spaces = opts?.spaceIds?.length
      ? visibleSpaces.filter((id) => opts.spaceIds!.includes(id))
      : visibleSpaces;
    if (spaces.length === 0) return { chunks: [], fusionSize: 0, signal: { bestDenseSim: null, strictSparseHits: 0 } };
    const result = await this.run(
      user,
      q,
      spaces,
      filters,
      0,
      env.rag.rerankCandidates,
      opts?.pageId,
      Math.min(Math.max(opts?.chunksPerDoc ?? env.rag.chunksPerDoc, 1), 4),
      remaining(),
    );
    const baseline = result.items.slice(0, limit);
    const fallback = (rerank?: RagRetrieval["rerank"]): RagRetrieval => ({
      chunks: baseline,
      fusionSize: result.fusionSize,
      ...(rerank ? { rerank } : {}),
      signal: { bestDenseSim: result.bestDenseSim, strictSparseHits: result.strictSparseHits },
      ...(result.degraded ? { degraded: result.degraded } : {}),
    });
    if (!q || result.items.length === 0) return fallback();
    if (!env.rag.rerankEnabled) return fallback();
    if (remaining() <= 0) return fallback("deadline");

    let route: Awaited<ReturnType<ModelGatewayService["resolve"]>>;
    try {
      route = await withDeadline(
        this.gateway.resolve("global", "", "rerank", { spaceIds: spaces }),
        remaining(),
        "rerank route",
      );
    } catch (err) {
      if (!(err instanceof Error) || !("code" in err) || err.code !== "MODEL_ROUTE_UNSET") {
        this.log.warn(`重排路由不可用，保留 RRF: ${String(err)}`);
      }
      return fallback(err instanceof Error && err.name === "TimeoutError" ? "timeout" : "unconfigured");
    }

    const candidates = pageDiverseCandidates(result.items, env.rag.rerankCandidates);
    if (remaining() <= 0) return fallback("deadline");
    try {
      const reranked = await rerankTexts(q, candidates.map((c) => `${c.title}\n${c.text}`), {
        baseUrl: route.apiBaseUrl,
        model: route.model,
        topN: Math.min(env.rag.rerankTopN, candidates.length),
        timeoutMs: Math.min(env.rag.rerankTimeoutMs, remaining()),
        apiKey: route.apiKey,
      });
      const bestRerankScore = reranked[0]?.score;
      const retained = reranked.map((r) => ({ ...candidates[r.index]!, score: r.score }));
      const bestRetainedDenseSim = retained.reduce<number | null>((best, chunk) =>
        chunk.denseSim === undefined ? best : best === null ? chunk.denseSim : Math.max(best, chunk.denseSim), null);
      return {
        chunks: retained,
        fusionSize: result.fusionSize,
        rerank: "applied",
        signal: {
          bestDenseSim: bestRetainedDenseSim,
          strictSparseHits: result.strictSparseHits,
          ...(bestRerankScore !== undefined ? { bestRerankScore } : {}),
        },
        ...(result.degraded ? { degraded: result.degraded } : {}),
      };
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError" || err.message === "rerank timeout");
      this.log.warn(`重排${timedOut ? "超时" : "失败"}，保留 RRF: ${String(err)}`);
      return fallback(timedOut ? "timeout" : "failed");
    }
  }

  private filtersOf(dto: SearchQueryDto): SearchFilters {
    return {
      types: dto.types ?? [],
      kinds: dto.kind ?? [],
      ...(dto.since ? { since: parseTimeParam("since", dto.since) } : {}),
      ...(dto.until ? { until: parseTimeParam("until", dto.until) } : {}),
    };
  }

  private async run(
    user: AuthUser,
    q: string,
    spaces: string[],
    filters: SearchFilters,
    offset: number,
    limit: number,
    pageId?: string,
    chunksPerDoc = 1,
    deadlineMs?: number,
  ): Promise<RunResult> {
    const deadlineAt = Date.now() + (deadlineMs ?? 15_000);
    const remaining = () => Math.max(0, deadlineAt - Date.now());
    let degraded: RunResult["degraded"];
    let vec: number[] | null = null;
    let embedModel = "";
    if (q) {
      try {
        const route = await withDeadline(
          this.gateway.resolve("global", "", "embedding"),
          remaining(),
          "embedding route",
        );
        embedModel = route.model;
        vec = await this.queryVector(q, route.baseUrl, route.model, remaining());
      } catch (err) {
        // 门禁未配置 / Provider 停用 / 超时 / 连接失败：只跑稀疏路，HTTP 仍 200（N17）。
        this.log.warn(`查询嵌入不可用，降级稀疏检索: ${String(err)}`);
        degraded = "embedding_unavailable";
      }
    }

    const visibleSql = this.acl.visiblePagesSql(user, spaces);
    if (!visibleSql || remaining() <= 0) return { ...emptyRun(), ...(degraded ? { degraded } : {}) };

    let denseHits = 0;
    let refetched = false;
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL hnsw.ef_search = 400");
        await tx.$executeRawUnsafe("SET LOCAL hnsw.iterative_scan = 'strict_order'");
        await tx.$executeRaw`CREATE TEMP TABLE visible ON COMMIT DROP AS ${visibleSql}`;
        await tx.$executeRawUnsafe("CREATE INDEX ON visible(page_id)");

        // 无关键词、只有过滤条件 → 按上传时间倒序列出（"今天上传的图片"这类浏览诉求）。
        if (!q) {
          const rows = await tx.$queryRaw<BrowseRow[]>`
            SELECT p.id AS page_id, p.space_id, p.title, p.type, p.created_at, p.updated_at,
                   p.index_version, c.id AS chunk_id, c.ordinal, c.text, c.anchor
            FROM pages p
            JOIN visible vis ON vis.page_id = p.id
            JOIN LATERAL (
              SELECT c2.id, c2.ordinal, c2.text, c2.anchor
              FROM chunks c2 WHERE c2.page_id = p.id ORDER BY c2.ordinal LIMIT 1
            ) c ON TRUE
            WHERE p.deleted_at IS NULL
              ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
              ${filterSql(filters)}
            ORDER BY p.created_at DESC, p.id
            LIMIT ${limit + 1}
            OFFSET ${offset}`;
          const items: RankedChunk[] = rows.slice(0, limit).map((r) => ({
            chunkId: r.chunk_id,
            pageId: r.page_id,
            spaceId: r.space_id,
            title: r.title,
            type: r.type,
            text: r.text,
            snippet: fallbackSnippet(r.text),
            anchor: r.anchor ?? {},
            ordinal: r.ordinal,
            indexVersion: r.index_version,
            score: 1,
            updatedAt: r.updated_at,
            createdAt: r.created_at,
            badges: ["filter"],
            overlap: 0,
          }));
          return {
            items,
            fusionSize: offset + rows.length,
            denseHits,
            refetched,
            bestDenseSim: null,
            // 浏览命中已由条件确认，计入证据，避免被"无答案"阈值清空上下文。
            strictSparseHits: items.length,
            degraded,
          };
        }

        let dense: DenseRow[] = [];
        if (vec) {
          dense = await this.densePass(tx, vec, embedModel, 200, filters, pageId);
          denseHits = dense.length;
          if (dense.length < TOP_PER_ROUTE && this.refetchActive < REFETCH_CONCURRENCY) {
            this.refetchActive += 1;
            refetched = true;
            try {
              dense = await this.densePass(tx, vec, embedModel, 1000, filters, pageId);
              denseHits = dense.length;
            } finally {
              this.refetchActive -= 1;
            }
          } else if (dense.length < TOP_PER_ROUTE) {
            degraded = "dense_refetch_skipped";
          }
        }

        const sparse = await this.sparsePass(tx, q, filters, pageId);
        let sts: StsRow[] = [];
        if (env.sts.enabled && vec) {
          try {
            sts = await this.stsPass(tx, q, vec, embedModel, filters, pageId);
          } catch (err) {
            this.log.warn(`STS 召回不可用，降级 dense+sparse: ${String(err)}`);
            sts = [];
          }
        }
        let knowledge: KnowledgeRow[] = [];
        if (env.knowledge.recallEnabled && vec) {
          const runMap = await this.activeRunMap(tx, spaces);
          if (runMap.size) {
            try {
              knowledge = await this.knowledgePass(tx, vec, filters, runMap, env.knowledge.recallK, pageId);
            } catch (err) {
              this.log.warn(`知识节点召回不可用，降级其余召回路: ${String(err)}`);
              knowledge = [];
            }
          }
        }
        const fused = fuse(dense, sparse.rows, sts, knowledge);
        const bestDenseSim = dense.length
          ? Math.max(...dense.map((r) => 1 - r.dist))
          : null;

        // 页面聚合：同页只保留 RRF 最高的一块；标题命中在页面层加权（不在块层）。
        const best = new Map<string, FusionRow>();
        for (const f of fused) {
          const prev = best.get(f.pageId);
          if (!prev || f.score > prev.score) best.set(f.pageId, f);
        }

        const sparseIds = new Set(sparse.rows.map((r) => r.id));
        const denseIds = new Set(dense.map((r) => r.id));
        const stsIds = new Set(sts.map((r) => r.id));
        const knowledgeIds = new Set(knowledge.map((r) => r.id));

        // 问句分词：文件名腿按词匹配，证据计数按词命中数。
        const lexRows = await tx.$queryRaw<{ t: string }[]>`
          SELECT DISTINCT unnest(tsvector_to_array(to_tsvector('jiebacfg', ${q}))) AS t`;
        const lexemes = [...new Set(lexRows.map((r) => normalize(r.t).toLowerCase()))]
          .filter((t) => t.length >= 2)
          .slice(0, LEXEME_LIMIT);

        // 文件名腿：整串子串优先，其次按分词覆盖；命中一律排在正文命中之前。
        const like = escapeLike(q);
        const namePatterns = lexemes.slice(0, NAME_PATTERN_LIMIT).map((l) => `%${escapeLike(l)}%`);
        const nameRows = await tx.$queryRaw<NameRow[]>`
          SELECT p.id AS page_id,
                 (p.title ILIKE ${like + "%"}) AS prefix_hit,
                 (p.title ILIKE ${"%" + like + "%"}) AS full_hit,
                 (SELECT count(*) FROM unnest(${lexemes}::text[]) AS l(t)
                   WHERE position(lower(l.t) in lower(p.title)) > 0) AS lex_hits
          FROM pages p
          JOIN visible vis ON vis.page_id = p.id
          WHERE (p.title ILIKE ${"%" + like + "%"}
            ${namePatterns.length ? Prisma.sql`OR p.title ILIKE ANY(${namePatterns}::text[])` : Prisma.empty})
            ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
            ${filterSql(filters)}
          ORDER BY full_hit DESC, prefix_hit DESC, lex_hits DESC, p.updated_at DESC
          LIMIT ${NAME_LIMIT}`;
        /** 页 → [徽标, 分值]：整串前缀 > 整串包含 > 分词覆盖（≥2 词或问句仅 1 词）。 */
        const nameScore = new Map<string, [HitBadge, number]>();
        for (const r of nameRows) {
          if (r.full_hit && r.prefix_hit) nameScore.set(r.page_id, ["prefix", NAME_PREFIX_SCORE]);
          else if (r.full_hit) nameScore.set(r.page_id, ["name", NAME_CONTAINS_SCORE]);
          else if (r.prefix_hit) nameScore.set(r.page_id, ["prefix", NAME_PREFIX_SCORE]);
          else if (r.lex_hits >= 2 || lexemes.length <= 1) {
            nameScore.set(r.page_id, ["name", NAME_PARTIAL_SCORE]);
          }
        }
        const nameHit = new Map<string, HitBadge>(
          [...nameScore].map(([id, [badge]]) => [id, badge]),
        );

        // 只在文件名里出现、正文零命中的页，取首块作为可展示的结果。
        const nameOnly = nameRows
          .filter((r) => nameScore.has(r.page_id) && !best.has(r.page_id))
          .map((r) => r.page_id);
        if (nameOnly.length) {
          const reps = await tx.$queryRaw<NameChunkRow[]>`
            SELECT DISTINCT ON (c.page_id) c.id, c.page_id, c.ordinal, c.text, c.anchor
            FROM chunks c
            WHERE c.page_id IN (${Prisma.join(nameOnly.map((id) => Prisma.sql`${id}::uuid`))})
            ORDER BY c.page_id, c.ordinal`;
          for (const c of reps) {
            best.set(c.page_id, {
              chunkId: c.id,
              pageId: c.page_id,
              ordinal: c.ordinal,
              text: c.text,
              anchor: c.anchor,
              score: nameScore.get(c.page_id)![1],
            });
          }
        }
        for (const [pid, [, base]] of nameScore) {
          const prev = best.get(pid);
          if (prev && prev.score < base) prev.score = base;
        }

        const pageIds = [...best.keys()];
        const pages = pageIds.length
          ? await tx.$queryRaw<PageRow[]>`
              SELECT p.id, p.space_id, p.title, p.type, p.created_at, p.updated_at, p.index_version,
                     (to_tsvector('jiebacfg', coalesce(p.title, '')) @@ websearch_to_tsquery('jiebacfg', ${q})) AS title_hit
              FROM pages p
              WHERE p.id IN (${Prisma.join(pageIds.map((id) => Prisma.sql`${id}::uuid`))})`
          : [];
        const meta = new Map(pages.map((p) => [p.id, p]));
        const ranked = pageIds
          .map((id) => {
            const chunk = best.get(id)!;
            const p = meta.get(id);
            const score = chunk.score * (p?.title_hit ? TITLE_BOOST : 1);
            return { chunk, page: p, score };
          })
          .filter((r): r is { chunk: FusionRow; page: PageRow; score: number } => Boolean(r.page))
          .sort((a, b) => b.score - a.score || a.chunk.pageId.localeCompare(b.chunk.pageId));

        const window = ranked.slice(offset, offset + limit);
        if (window.length === 0) {
          return {
            items: [] as RankedChunk[],
            fusionSize: ranked.length,
            denseHits,
            refetched,
            bestDenseSim,
            strictSparseHits: sparse.strictHits,
            degraded,
          };
        }
        const badgeOf = (chunkId: string, pageId: string, titleHit: boolean): HitBadge[] => {
          const b: HitBadge[] = [];
          const name = nameHit.get(pageId);
          if (name) b.push(name);
          if (titleHit) b.push("title");
          if (sparseIds.has(chunkId)) b.push("keyword");
          if (denseIds.has(chunkId)) b.push("semantic");
          if (stsIds.has(chunkId)) b.push("sts");
          if (knowledgeIds.has(chunkId)) b.push("knowledge");
          return b;
        };

        const toItem = (chunk: FusionRow, page: PageRow, score: number): RankedChunk => ({
          chunkId: chunk.chunkId,
          pageId: chunk.pageId,
          spaceId: page.space_id,
          title: page.title,
          type: page.type,
          text: chunk.text,
          snippet: "",
          anchor: chunk.anchor ?? {},
          ordinal: chunk.ordinal,
          indexVersion: page.index_version,
          score: Number(score.toFixed(6)),
          updatedAt: page.updated_at,
          createdAt: page.created_at,
          badges: badgeOf(chunk.chunkId, chunk.pageId, page.title_hit),
          overlap: overlapCount(lexemes, `${page.title}\n${chunk.text}`),
          ...(chunk.denseSim !== undefined ? { denseSim: chunk.denseSim } : {}),
        });

        const items: RankedChunk[] = window.map(({ chunk, page, score }) => toItem(chunk, page!, score));

        // RAG 上下文补块：页面聚合只留每页 RRF 最高的一块，答案常在同页靠后的块里。
        // 仅 ragRetrieve 传 chunksPerDoc>1；/search 清单仍是一页一条，行为不变。
        if (chunksPerDoc > 1) {
          const inWindow = new Set(window.map((w) => w.chunk.pageId));
          const seen = new Set(items.map((i) => i.chunkId));
          const perPage = new Map<string, number>();
          const cap = limit * chunksPerDoc;
          // 词块（表格单元格、标题残片）先让位：相似度极高却不含可作答的正文，
          // 会把每页名额占满，把同页的正文块挤到门外（实测见 env.rag.minEvidenceTokens）。
          // 第一趟只收有正文量的块，收不满再第二趟照旧全收，纯表格页不因门槛丢召回。
          const thin = (t: string) => estimateTokens(t) < env.rag.minEvidenceTokens;
          for (const skipThin of [true, false]) {
            for (const f of fused) {
              if (items.length >= cap) break;
              if (!inWindow.has(f.pageId) || seen.has(f.chunkId)) continue;
              if ((perPage.get(f.pageId) ?? 0) + 1 >= chunksPerDoc) continue;
              if (skipThin && thin(f.text)) continue;
              const page = meta.get(f.pageId);
              if (!page) continue;
              perPage.set(f.pageId, (perPage.get(f.pageId) ?? 0) + 1);
              seen.add(f.chunkId);
              items.push(toItem(f, page, f.score));
            }
          }
        }

        const snippets = await this.headlines(
          tx,
          items.map((i) => i.chunkId),
          q,
        );
        for (const it of items) it.snippet = snippets.get(it.chunkId) ?? fallbackSnippet(it.text);
        return { items, fusionSize: ranked.length, denseHits, refetched, bestDenseSim, strictSparseHits: sparse.strictHits, degraded };
      },
      { timeout: Math.max(1, remaining()), maxWait: Math.max(1, Math.min(5_000, remaining())) },
    );
  }

  /** 标题联想（限 8 条）：与检索共用可见页谓词，归档空间与软删页天然排除。 */
  async suggest(user: AuthUser, q: string) {
    const s = normalize(q);
    if (!s) return { items: [] };
    const started = Date.now();
    const spaces = await this.acl.visibleSpaceIds(user);
    if (spaces.length === 0) return { items: [] };
    const visibleSql = this.acl.visiblePagesSql(user, spaces);
    if (!visibleSql) return { items: [] };

    const like = escapeLike(s);
    const rows = await this.prisma.$queryRaw<SuggestRow[]>`
      WITH vis AS (${visibleSql})
      SELECT p.id AS page_id, p.space_id, p.title, p.type, p.updated_at,
             (p.title ILIKE ${like + "%"}) AS prefix_hit
      FROM pages p
      JOIN vis ON vis.page_id = p.id
      WHERE p.deleted_at IS NULL AND p.title ILIKE ${"%" + like + "%"}
      ORDER BY prefix_hit DESC, p.updated_at DESC, p.id
      LIMIT 8`;

    this.log.log(
      `suggest q=${JSON.stringify(s)} user=${user.id} items=${rows.length} ms=${Date.now() - started}`,
    );
    return {
      items: rows.map((r) => ({
        pageId: r.page_id,
        spaceId: r.space_id,
        title: r.title,
        type: r.type,
        updatedAt: r.updated_at,
      })),
    };
  }

  /** 单飞 + 硬超时（查询侧默认 800 ms，超时由 embedTexts 的 AbortSignal 触发）。 */
  private queryVector(q: string, baseUrl: string, model: string, deadlineMs?: number): Promise<number[]> {
    const key = `${baseUrl}\u0000${model}\u0000${q}`;
    const timeoutMs = deadlineMs === undefined ? env.embed.queryTimeoutMs : Math.min(env.embed.queryTimeoutMs, deadlineMs);
    const running = this.inflight.get(key);
    if (running) return withDeadline(running, timeoutMs, "embedding");
    const p = embedTexts([q], {
      baseUrl,
      fallbackBaseUrl: env.embed.fallbackBaseUrl,
      model,
      dim: env.embed.dim,
      timeoutMs,
    })
      .then((rows) => {
        const v = rows[0];
        if (!v) throw new Error("嵌入服务返回空结果");
        return v;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /**
   * 两段式稠密召回：内层单表 HNSW（无 join、无次级键），外层再做 ACL/版本/软删过滤。
   * K=1000 补取趟允许退化为精确 Seq Scan（50k 实测约 91 ms）。
   */
  private async densePass(
    tx: Prisma.TransactionClient,
    vec: number[],
    model: string,
    k: number,
    filters: SearchFilters,
    pageId?: string,
  ): Promise<DenseRow[]> {
    const v = `[${vec.join(",")}]`;
    return tx.$queryRaw<DenseRow[]>`
      WITH cand AS MATERIALIZED (
        SELECT c.id, c.page_id, c.ordinal, c.index_version,
               c.embedding <=> ${v}::vector AS dist
        FROM chunks c
        WHERE c.embedding IS NOT NULL AND c.embed_model = ${model}
          ${pageId ? Prisma.sql`AND c.page_id = ${pageId}::uuid` : Prisma.empty}
        ORDER BY c.embedding <=> ${v}::vector
        LIMIT ${k}
      )
      SELECT cand.id, cand.page_id, cand.ordinal, cand.dist, c2.text, c2.anchor
      FROM cand
      JOIN pages p ON p.id = cand.page_id AND p.index_version = cand.index_version
      JOIN visible vis ON vis.page_id = cand.page_id
      JOIN chunks c2 ON c2.id = cand.id
      WHERE p.deleted_at IS NULL
        ${filterSql(filters)}
      ORDER BY cand.dist ASC, cand.page_id, cand.ordinal
      LIMIT ${TOP_PER_ROUTE}`;
  }

  /** 稀疏召回：缺省标准 Okapi BM25；严格查询优先，零命中时用 jieba 词元 OR 降级。 */
  private async sparsePass(
    tx: Prisma.TransactionClient,
    q: string,
    filters: SearchFilters,
    pageId?: string,
  ): Promise<{ rows: SparseRow[]; strictHits: number }> {
    if (env.rag.sparseAlgorithm === "bm25") return this.bm25Pass(tx, q, filters, pageId);
    const rows = await tx.$queryRaw<SparseRow[]>`
      SELECT c.id, c.page_id, c.ordinal, c.text, c.anchor,
             ts_rank_cd(c.tsv, websearch_to_tsquery('jiebacfg', ${q})) AS score
      FROM chunks c
      JOIN visible vis ON vis.page_id = c.page_id
      JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version
      WHERE c.tsv @@ websearch_to_tsquery('jiebacfg', ${q})
        AND p.deleted_at IS NULL
        ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
        ${filterSql(filters)}
      ORDER BY score DESC, c.id
      LIMIT ${TOP_PER_ROUTE}`;
    if (rows.length > 0) return { rows, strictHits: rows.length };
    const fallback = await tx.$queryRaw<SparseRow[]>`
      WITH tq AS (
        SELECT to_tsquery('jiebacfg', string_agg(quote_literal(lexeme), ' | ')) AS q
        FROM unnest(to_tsvector('jiebacfg', ${q}))
      )
      SELECT c.id, c.page_id, c.ordinal, c.text, c.anchor,
             ts_rank_cd(c.tsv, tq.q) AS score
      FROM chunks c
      JOIN visible vis ON vis.page_id = c.page_id
      JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version
      CROSS JOIN tq
      WHERE tq.q IS NOT NULL AND c.tsv @@ tq.q
        AND p.deleted_at IS NULL
        ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
        ${filterSql(filters)}
      ORDER BY score DESC, c.id
      LIMIT ${TOP_PER_ROUTE}`;
    return { rows: fallback, strictHits: 0 };
  }

  private async bm25Pass(
    tx: Prisma.TransactionClient,
    q: string,
    filters: SearchFilters,
    pageId?: string,
  ): Promise<{ rows: SparseRow[]; strictHits: number }> {
    const rows = await tx.$queryRaw<(SparseRow & { strict_hits: number })[]>`
      WITH allterms AS MATERIALIZED (
        SELECT DISTINCT u.lexeme AS term
        FROM unnest(to_tsvector('jiebacfg', ${q})) AS u
        WHERE btrim(u.lexeme) <> ''
      ), qterms AS MATERIALIZED (
        SELECT term FROM (
          SELECT term, row_number() OVER (ORDER BY term) AS rn FROM allterms
        ) terms WHERE rn <= ${LEXEME_LIMIT}
      ), corpus AS (
        SELECT count(*)::double precision AS n,
               greatest(avg(c.token_count), 1)::double precision AS avgdl
        FROM chunks c
        JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version
        WHERE p.deleted_at IS NULL
      ), term_df AS MATERIALIZED (
        SELECT qt.term, count(*)::double precision AS df
        FROM search_bm25_terms t
        JOIN qterms qt ON qt.term = t.term
        JOIN chunks c ON c.id = t.chunk_id
        JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version
        WHERE p.deleted_at IS NULL
        GROUP BY qt.term
      ), candidates AS MATERIALIZED (
        SELECT c.id, c.page_id, c.ordinal, c.text, c.anchor, c.token_count,
               (c.tsv @@ websearch_to_tsquery('jiebacfg', ${q})) AS websearch_match
        FROM search_bm25_terms t
        JOIN allterms qt ON qt.term = t.term
        JOIN chunks c ON c.id = t.chunk_id
        JOIN visible vis ON vis.page_id = c.page_id
        JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version
        WHERE p.deleted_at IS NULL
          ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
          ${filterSql(filters)}
        GROUP BY c.id, c.page_id, c.ordinal, c.text, c.anchor, c.token_count, c.tsv
      ), scored AS (
        SELECT c.id, c.page_id, c.ordinal, c.text, c.anchor,
               c.websearch_match,
               ((SELECT count(*) FROM search_bm25_terms t JOIN qterms qt ON qt.term = t.term WHERE t.chunk_id = c.id) = (SELECT count(*) FROM qterms)) AS all_body_terms,
               (SELECT coalesce(sum(
                 ln(1 + (corpus.n - df.df + 0.5) / (df.df + 0.5)) *
                 (t.tf * 2.2) / (t.tf + 1.2 * (0.25 + 0.75 * c.token_count / corpus.avgdl))
               ), 0) FROM search_bm25_terms t
                 JOIN qterms qt ON qt.term = t.term
                 JOIN term_df df ON df.term = qt.term
                 WHERE t.chunk_id = c.id) AS score
        FROM candidates c
        CROSS JOIN corpus
        GROUP BY c.id, c.page_id, c.ordinal, c.text, c.anchor, c.token_count, c.websearch_match, corpus.n, corpus.avgdl
      ), ranked AS (
        SELECT scored.*, count(*) FILTER (WHERE websearch_match) OVER () AS strict_hits
        FROM scored
      )
      SELECT id, page_id, ordinal, text, anchor, score, strict_hits
      FROM ranked
      ORDER BY websearch_match DESC, all_body_terms DESC, score DESC, id
      LIMIT ${TOP_PER_ROUTE}`;
    return { rows, strictHits: Number(rows[0]?.strict_hits ?? 0) };
  }

  /** STS sidecar 客户端配置（走 env 的 host 地址，而非网关目的）。 */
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
   * STS 召回候选池：独立 HNSW 取 dense 近邻 top-N（N=env.sts.recallPool），
   * 携带 sts_tokens/sts_token_count；未编码 tokens 的 chunk 为 NULL，调用侧过滤。
   * 与 densePass 同型（同 ef_search/strict_order 会话设置），外层再走 ACL/版本/软删过滤。
   */
  private async stsCandidatePass(
    tx: Prisma.TransactionClient,
    vec: number[],
    model: string,
    k: number,
    filters: SearchFilters,
    pageId?: string,
  ): Promise<{
    id: string;
    page_id: string;
    ordinal: number;
    text: string;
    anchor: unknown;
    sts_tokens: Buffer | null;
    sts_token_count: number | null;
  }[]> {
    const v = `[${vec.join(",")}]`;
    return tx.$queryRaw`
      WITH cand AS MATERIALIZED (
        SELECT c.id, c.page_id, c.ordinal, c.index_version,
               c.sts_tokens, c.sts_token_count
        FROM chunks c
        WHERE c.embedding IS NOT NULL AND c.embed_model = ${model}
          ${pageId ? Prisma.sql`AND c.page_id = ${pageId}::uuid` : Prisma.empty}
        ORDER BY c.embedding <=> ${v}::vector
        LIMIT ${k}
      )
      SELECT cand.id, cand.page_id, cand.ordinal, cand.sts_tokens, cand.sts_token_count, c2.text, c2.anchor
      FROM cand
      JOIN pages p ON p.id = cand.page_id AND p.index_version = cand.index_version
      JOIN visible vis ON vis.page_id = cand.page_id
      JOIN chunks c2 ON c2.id = cand.id
      WHERE p.deleted_at IS NULL
        ${filterSql(filters)}
      ORDER BY cand.page_id, cand.ordinal`;
  }

  /**
   * STS 召回路：dense 近邻 top-N（N=env.sts.recallPool）中带 tokens 的 chunk，
   * 交 sidecar 做 query encode + maxsim 打分，按 MaxSim 降序返回（作为独立召回路的 rank）。
   * 任一环节失败抛出，由调用方降级（sts=[]，dense/sparse 不受影响）。
   */
  private async stsPass(
    tx: Prisma.TransactionClient,
    q: string,
    vec: number[],
    model: string,
    filters: SearchFilters,
    pageId?: string,
  ): Promise<StsRow[]> {
    const candidates = await this.stsCandidatePass(tx, vec, model, env.sts.recallPool, filters, pageId);
    const docs = candidates
      .filter((c) => c.sts_tokens && c.sts_token_count)
      .map((c) => ({
        chunkId: c.id,
        tokenCount: c.sts_token_count!,
        tokenBytes: Buffer.from(c.sts_tokens!),
      }));
    if (docs.length === 0) return [];
    const cfg = this.stsConfig();
    const query = await stsQuery(q, cfg);
    const scores = await stsScore(query.tokenBytes, docs, cfg);
    const scoreById = new Map(docs.map((d, i) => [d.chunkId, scores[i]]));
    return candidates
      .filter((c) => c.sts_tokens && c.sts_token_count)
      .map((c) => ({
        id: c.id,
        page_id: c.page_id,
        ordinal: c.ordinal,
        text: c.text,
        anchor: c.anchor,
        score: scoreById.get(c.id)!,
      }))
      .sort((a, b) => b.score - a.score);
  }

  /** 空间 → 活跃发布 runId；只保留确有活跃发布的空间。 */
  private async activeRunMap(tx: Prisma.TransactionClient, spaces: string[]): Promise<Map<string, string>> {
    if (spaces.length === 0) return new Map();
    const rows = await tx.knowledgeGraphPublication.findMany({
      where: { spaceId: { in: spaces } },
      select: { spaceId: true, activeRunId: true },
    });
    const map = new Map<string, string>();
    for (const r of rows) if (r.activeRunId) map.set(r.spaceId, r.activeRunId);
    return map;
  }

  /**
   * 知识节点召回（GraphRAG）：对活跃发布中的知识节点按查询向量做精确近邻，经证据链落到块；
   * 同一块取最小节点距离，按节点（余弦）相似度排序。节点规模远小于块数（当前百级），精确扫描，
   * 且避免 HNSW 按空间过滤在 ANN 后丢失召回。无活跃发布或无嵌入节点时返回空。
   */
  private async knowledgePass(
    tx: Prisma.TransactionClient,
    vec: number[],
    filters: SearchFilters,
    spaceRunMap: Map<string, string>,
    k: number,
    pageId?: string,
  ): Promise<KnowledgeRow[]> {
    if (spaceRunMap.size === 0) return [];
    const v = `[${vec.join(",")}]`;
    // (space_id, run_id) 二元组须走 Prisma.sql：否则整体被当作单一文本参数，导致 record = text。
    const pairs = [...spaceRunMap.entries()].map(([s, r]) => Prisma.sql`(${s}::uuid, ${r}::uuid)`);
    const rows = await tx.$queryRaw<
      { id: string; page_id: string; ordinal: number; text: string; anchor: unknown; dist: number }[]
    >`
      WITH node_dist AS (
        SELECT c.id, c.page_id, c.ordinal, c.text, c.anchor,
               MIN(cosine_distance(n.embedding, ${v}::vector)) AS dist
          FROM knowledge_nodes n
          JOIN knowledge_evidence e ON e.node_id = n.id
          JOIN pages p ON p.id = e.page_id
          JOIN visible vis ON vis.page_id = p.id
          JOIN chunks c ON c.id = e.chunk_id
         WHERE n.embedding IS NOT NULL
           AND (n.space_id, n.run_id) IN (${Prisma.join(pairs, ",")})
           AND p.deleted_at IS NULL
           ${pageId ? Prisma.sql`AND p.id = ${pageId}::uuid` : Prisma.empty}
           ${filterSql(filters)}
         GROUP BY c.id, c.page_id, c.ordinal, c.text, c.anchor
      )
      SELECT id, page_id, ordinal, text, anchor, dist FROM node_dist
       ORDER BY dist ASC
       LIMIT ${k}`;
    return rows.map((r) => ({
      id: r.id,
      page_id: r.page_id,
      ordinal: r.ordinal,
      text: r.text,
      anchor: r.anchor,
      score: 1 - r.dist,
    }));
  }

  /** ts_headline 若不可用则整体退化为定长片段（spike 未验证过，M1 允许）。 */
  private async headlines(
    tx: Prisma.TransactionClient,
    chunkIds: string[],
    q: string,
  ): Promise<Map<string, string>> {
    if (chunkIds.length === 0) return new Map();
    try {
      const rows = await tx.$queryRaw<{ id: string; snippet: string }[]>`
        SELECT c.id,
               ts_headline('jiebacfg', c.text, websearch_to_tsquery('jiebacfg', ${q}),
                           'MaxFragments=1,ShortWord=3,MaxWords=40,MinWords=10') AS snippet
        FROM chunks c
        WHERE c.id IN (${Prisma.join(chunkIds.map((id) => Prisma.sql`${id}::uuid`))})`;
      return new Map(rows.map((r) => [r.id, r.snippet]));
    } catch (err) {
      this.log.warn(`ts_headline 不可用，退化为定长片段: ${String(err)}`);
      return new Map();
    }
  }
}

type FusionRow = {
  chunkId: string;
  pageId: string;
  ordinal: number;
  text: string;
  anchor: unknown;
  score: number;
  denseSim?: number;
  stsScore?: number;
};

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`${label} timeout`);
          error.name = "TimeoutError";
          reject(error);
        }, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pageDiverseCandidates(items: RankedChunk[], cap: number): RankedChunk[] {
  const pages = new Map<string, RankedChunk[]>();
  for (const item of items) {
    const group = pages.get(item.pageId);
    if (group) group.push(item);
    else pages.set(item.pageId, [item]);
  }
  const result: RankedChunk[] = [];
  for (let ordinal = 0; result.length < cap; ordinal += 1) {
    for (const group of pages.values()) {
      const item = group[ordinal];
      if (!item) continue;
      result.push(item);
      if (result.length === cap) break;
    }
    if (ordinal >= items.length) break;
  }
  return result;
}

function fuse(dense: DenseRow[], sparse: SparseRow[], sts?: StsRow[], knowledge?: KnowledgeRow[]): FusionRow[] {
  const acc = new Map<string, FusionRow>();
  const add = (row: RowBase, rank: number, stsScore?: number) => {
    const prev = acc.get(row.id);
    const inc = 1 / (RRF_K + rank);
    if (prev) {
      prev.score += inc;
      if (stsScore !== undefined) prev.stsScore = stsScore;
      return;
    }
    acc.set(row.id, {
      chunkId: row.id,
      pageId: row.page_id,
      ordinal: row.ordinal,
      text: row.text,
      anchor: row.anchor,
      score: inc,
      // sparse/STS 行没有 dist；仅在存在时设 denseSim，避免 NaN 污染 RAG 无答案闸门。
      denseSim: row.dist !== undefined ? 1 - row.dist : undefined,
      ...(stsScore !== undefined ? { stsScore } : {}),
    });
  };
  dense.forEach((r, i) => add(r, i + 1));
  sparse.forEach((r, i) => add(r, i + 1));
  sts?.forEach((r, i) => add(r, i + 1, r.score));
  knowledge?.forEach((r, i) => add(r, i + 1));
  return [...acc.values()].sort(
    (a, b) =>
      b.score - a.score ||
      a.pageId.localeCompare(b.pageId) ||
      a.ordinal - b.ordinal,
  );
}

type SearchItem = {
  pageId: string;
  spaceId: string;
  title: string;
  type: string;
  snippet: string;
  anchor: unknown;
  score: number;
  createdAt: Date;
  updatedAt: Date;
  badges: HitBadge[];
};

function parseOffset(dto: SearchQueryDto): number {
  const raw = dto.cursor ?? (dto.offset !== undefined ? String(dto.offset) : "0");
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new BadRequestException("cursor 非法");
  return n;
}

function normalize(q: string): string {
  return q.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * 过滤谓词（页别名固定为 p）：正文两路、文件名腿、浏览腿共用同一份，
 * 避免"某一路忘了带条件"导致结果互相漏。
 */
function filterSql(f: SearchFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (f.types.length) parts.push(Prisma.sql`p.type = ANY(${f.types}::text[])`);
  if (f.since) parts.push(Prisma.sql`p.created_at >= ${f.since}`);
  if (f.until) parts.push(Prisma.sql`p.created_at < ${f.until}`);
  if (f.kinds.length) {
    const mimes = f.kinds.flatMap((k) => KIND_MIME_PATTERNS[k].map((m) => Prisma.sql`o.mime LIKE ${m}`));
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM page_objects po JOIN objects o ON o.id = po.object_id
      WHERE po.page_id = p.id AND po.role = 'source' AND (${Prisma.join(mimes, " OR ")}))`);
  }
  return parts.length ? Prisma.sql`AND ${Prisma.join(parts, " AND ")}` : Prisma.empty;
}

function hasFilters(f: SearchFilters): boolean {
  return f.types.length > 0 || f.kinds.length > 0 || f.since !== undefined || f.until !== undefined;
}

/**
 * 问句分词在给定文本中的加权命中数（降级清单的证据强度）：
 * 长词/型号串（≥5 字符）区分度高，计 2；其余计 1。阈值在调用侧统一按 ≥2 判。
 */
function overlapCount(lexemes: string[], text: string): number {
  if (lexemes.length === 0) return 0;
  const hay = normalize(text).toLowerCase();
  let n = 0;
  for (const lex of lexemes) {
    if (hay.includes(lex)) n += lex.length >= 5 ? 2 : 1;
  }
  return n;
}

function fallbackSnippet(text: string): string {
  const clean = text.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
}

function empty() {
  return { items: [] as SearchItem[], nextCursor: null, hasMore: false };
}

function emptyRun(): RunResult {
  return {
    items: [],
    fusionSize: 0,
    denseHits: 0,
    refetched: false,
    bestDenseSim: null,
    strictSparseHits: 0,
  };
}