import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuthUser } from "../common/auth-context";
import { AclService } from "../pages/acl.service";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";

const SEMANTIC_TOP = 6;
const SEMANTIC_MIN = 0.8;
const TOPIC_TOP = 6;
const TOPIC_MIN = 0.35;
const TOPIC_MIN_SHARED = 2;
const KEYWORD_LIMIT = 8;
const KEYWORD_POOL = 60;
const GRAPH_NODE_LIMIT = 500;
const GRAPH_EDGE_LIMIT = 5000;
const GRAPH_LOCK_ID = 734221;

const KEYWORD_STOP = new Set([
  "我们", "他们", "你们", "可以", "以及", "或者", "如果", "因为", "所以", "但是", "不过",
  "进行", "通过", "已经", "目前", "现在", "这个", "那个", "这些", "那些", "什么", "怎么",
  "需要", "应该", "没有", "不是", "就是", "还是", "只是", "一个", "一种", "一些", "这样",
  "那么", "其中", "对于", "关于", "根据", "按照", "由于", "然而", "并且", "而且", "另外",
  "介绍", "内容", "问题", "方法", "使用", "相关", "主要", "包括", "基于", "实现", "支持",
  "用于", "出现", "提供", "采用", "表示", "认为", "整个", "本次", "这种", "以上",
  "http", "https", "www", "com", "cn", "html", "appmsg", "fmt", "stream", "octet", "application",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "mmbiz", "qpic", "wx", "cdn", "img",
]);

export type PageEdgeKind = "link" | "semantic" | "topic";
export type PageEdgeTier = "candidate" | "direct" | "cross_level" | "indirect";

export interface RelatedItem {
  pageId: string;
  title: string;
  type: string;
  spaceId: string;
  spaceName: string;
  kinds: PageEdgeKind[];
  weight: number;
  keywords: string[];
}

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  spaceId: string;
  spaceName: string;
  chunks: number;
  degree: number;
  clusterId: string;
  summary: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: PageEdgeKind;
  kinds: PageEdgeKind[];
  weight: number;
  tier: PageEdgeTier;
  via: string[];
}

export interface GraphPayload {
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: Array<{ id: string; label: string; size: number }>;
  truncated: boolean;
}

/** L1 话题视图（`/graph?mode=topic`，提案 §4.1）：节点是话题，边保留 cooccur/normalized/link 三种语义。 */
export interface TopicGraphNode {
  id: string;
  name: string;
  level: string;
  spaceId: string;
  spaceName: string;
  docs: number;
  coreDocs: number;
  degree: number;
  mergedInto: string | null;
}

export interface TopicGraphEdge {
  from: string;
  to: string;
  kind: string;
  weight: number;
  via: string[];
  support: number;
}

export interface TopicGraphPayload {
  nodes: TopicGraphNode[];
  edges: TopicGraphEdge[];
  truncated: boolean;
}

@Injectable()
export class GraphService {
  private readonly log = new Logger(GraphService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly settings: SettingsService,
  ) {}

  async rebuild(spaceId?: string): Promise<{ pages: number; failed: number; edges: number; ms: number }> {
    const started = Date.now();
    const cross = await this.crossSpace();
    let result: { pages: number; edges: number };
    try {
      result = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx);
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM pages
        WHERE deleted_at IS NULL ${spaceId ? Prisma.sql`AND space_id = ${spaceId}::uuid` : Prisma.empty}
        ORDER BY updated_at DESC`;
      // 全量重建只回收候选边：已定级的边归话题层所有，由 K4 定级工序负责改判与下线。
      if (!spaceId) await tx.$executeRaw`DELETE FROM page_edges WHERE tier = 'candidate'`;
      for (const row of rows) {
        await this.recomputePageTx(tx, row.id, cross, spaceId ? "incremental" : "outgoing", false);
      }
      await this.rebuildLinkEdges(tx, cross);
      await tx.$executeRaw`
        DELETE FROM page_edges e USING pages p
        WHERE (p.id = e.src_page_id OR p.id = e.dst_page_id) AND p.deleted_at IS NOT NULL`;
      await tx.$executeRaw`
        DELETE FROM page_vectors pv USING pages p
        WHERE p.id = pv.page_id AND p.deleted_at IS NOT NULL`;
      return { pages: rows.length, edges: await tx.pageEdge.count() };
      }, { maxWait: 10_000, timeout: 300_000 });
    } catch (error) {
      this.log.error("图谱重建失败", error instanceof Error ? error.stack : String(error));
      throw error;
    }
    return { ...result, failed: 0, ms: Date.now() - started };
  }

  async onPageIndexed(pageId: string): Promise<void> {
    await this.recomputePage(pageId).catch((err) =>
      this.log.warn(`图谱增量失败 page=${pageId}: ${String(err)}`),
    );
  }

  async recomputePage(pageId: string): Promise<void> {
    const cross = await this.crossSpace();
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx);
      await this.recomputePageTx(tx, pageId, cross, "incremental", true);
    }, { maxWait: 10_000, timeout: 60_000 });
  }

  private async lock(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GRAPH_LOCK_ID})`;
  }

  private async recomputePageTx(
    tx: Prisma.TransactionClient,
    pageId: string,
    cross: boolean,
    mode: "incremental" | "outgoing",
    refreshLinks: boolean,
  ): Promise<void> {
    const page = await tx.page.findUnique({
      where: { id: pageId },
      select: { id: true, spaceId: true, type: true, title: true, indexVersion: true, deletedAt: true },
    });
    if (!page || page.deletedAt) return;
    const oldPeers = mode === "incremental"
      ? await tx.$queryRaw<{ peer: string }[]>`
          SELECT DISTINCT CASE WHEN src_page_id = ${pageId}::uuid THEN dst_page_id ELSE src_page_id END AS peer
          FROM page_edges
          WHERE kind IN ('semantic','topic')
            AND (src_page_id = ${pageId}::uuid OR dst_page_id = ${pageId}::uuid)`
      : [];

    const vec = await tx.$executeRaw`
      INSERT INTO page_vectors (page_id, index_version, embed_model, embedding, keywords, updated_at)
      SELECT ${page.id}::uuid, ${page.indexVersion}, min(c.embed_model), avg(c.embedding), ARRAY[]::text[], now()
      FROM chunks c
      WHERE c.page_id = ${page.id}::uuid AND c.index_version = ${page.indexVersion} AND c.embedding IS NOT NULL
      HAVING count(*) > 0
      ON CONFLICT (page_id) DO UPDATE SET
        index_version = EXCLUDED.index_version,
        embed_model = EXCLUDED.embed_model,
        embedding = EXCLUDED.embedding,
        updated_at = now()`;

    await tx.$executeRaw`
      DELETE FROM page_edges
      WHERE src_page_id = ${page.id}::uuid AND kind IN ('semantic','topic','link')
        AND NOT (kind IN ('semantic','topic') AND tier <> 'candidate')`;
    if (mode === "incremental") {
      await tx.$executeRaw`
        DELETE FROM page_edges
        WHERE dst_page_id = ${page.id}::uuid AND kind IN ('semantic','topic') AND tier = 'candidate'`;
    }

    if (vec === 0) {
      await tx.$executeRaw`DELETE FROM page_vectors WHERE page_id = ${page.id}::uuid`;
      if (mode === "incremental") {
        for (const peer of oldPeers) await this.rebuildAutoEdges(tx, peer.peer, cross);
      }
      if (refreshLinks) await this.rebuildLinkEdges(tx, cross);
      return;
    }

    const keywords = await this.keywordsFor(tx, page.id, page.indexVersion);
    await tx.$executeRaw`
      UPDATE page_vectors SET keywords = ${
        keywords.length
          ? Prisma.sql`ARRAY[${Prisma.join(keywords.map((k) => Prisma.sql`${k}`))}]::text[]`
          : Prisma.sql`ARRAY[]::text[]`
      } WHERE page_id = ${page.id}::uuid`;

    const newPeers = [
      ...(await this.semanticEdges(tx, page.id, cross)).map((row) => row.dst_page_id),
      ...(await this.topicEdges(tx, page.id, page.spaceId, keywords, cross)),
    ];
    if (mode === "incremental") {
      for (const peer of new Set([...oldPeers.map((row) => row.peer), ...newPeers])) {
        if (peer !== page.id) await this.rebuildAutoEdges(tx, peer, cross);
      }
    }
    if (refreshLinks) await this.rebuildLinkEdges(tx, cross);
  }

  private async rebuildAutoEdges(tx: Prisma.TransactionClient, pageId: string, cross: boolean): Promise<void> {
    const rows = await tx.$queryRaw<{ space_id: string; keywords: string[] }[]>`
      SELECT p.space_id, pv.keywords
      FROM pages p JOIN page_vectors pv ON pv.page_id = p.id
      WHERE p.id = ${pageId}::uuid AND p.deleted_at IS NULL
        AND pv.index_version = p.index_version`;
    const row = rows[0];
    if (!row) {
      await tx.$executeRaw`
        DELETE FROM page_edges
        WHERE src_page_id = ${pageId}::uuid AND kind IN ('semantic','topic') AND tier = 'candidate'`;
      return;
    }
    await tx.$executeRaw`
      DELETE FROM page_edges
      WHERE src_page_id = ${pageId}::uuid AND kind IN ('semantic','topic') AND tier = 'candidate'`;
    await this.semanticEdges(tx, pageId, cross);
    await this.topicEdges(tx, pageId, row.space_id, row.keywords ?? [], cross);
  }

  async related(user: AuthUser, pageId: string, limit: number): Promise<{ items: RelatedItem[] }> {
    const level = await this.acl.effectiveLevel(user, pageId);
    if (level === "none") throw new NotFoundException("页面不存在");

    const rows = await this.prisma.$queryRaw<
      { peer: string; kind: PageEdgeKind; weight: number; evidence: Prisma.JsonValue }[]
    >`
      SELECT dst_page_id AS peer, kind, weight, evidence FROM page_edges WHERE src_page_id = ${pageId}::uuid
      UNION ALL
      SELECT src_page_id AS peer, kind, weight, evidence FROM page_edges WHERE dst_page_id = ${pageId}::uuid`;
    if (rows.length === 0) return { items: [] };

    const visible = await this.acl.visiblePageIdsFor(user, rows.map((r) => r.peer));
    const merged = new Map<string, { kinds: Set<PageEdgeKind>; weight: number; keywords: Set<string> }>();
    for (const row of rows) {
      if (!visible.has(row.peer)) continue;
      const cur = merged.get(row.peer) ?? { kinds: new Set<PageEdgeKind>(), weight: 0, keywords: new Set<string>() };
      cur.kinds.add(row.kind);
      cur.weight = Math.max(cur.weight, Number(row.weight));
      const kw = (row.evidence as { keywords?: string[] } | null)?.keywords;
      if (Array.isArray(kw)) kw.forEach((k) => cur.keywords.add(k));
      merged.set(row.peer, cur);
    }
    const ids = [...merged.keys()];
    if (ids.length === 0) return { items: [] };
    const pages = await this.prisma.page.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true, title: true, type: true, spaceId: true, space: { select: { name: true } } },
    });
    const byId = new Map(pages.map((p) => [p.id, p]));
    const rank = (kinds: Set<PageEdgeKind>) => (kinds.has("link") ? 0 : kinds.has("semantic") ? 1 : 2);
    const items: RelatedItem[] = [];
    for (const [peer, info] of merged) {
      const p = byId.get(peer);
      if (!p) continue;
      items.push({
        pageId: p.id,
        title: p.title,
        type: p.type,
        spaceId: p.spaceId,
        spaceName: p.space.name,
        kinds: [...info.kinds],
        weight: info.weight,
        keywords: [...info.keywords].slice(0, 4),
      });
    }
    items.sort((a, b) => rank(new Set(a.kinds)) - rank(new Set(b.kinds)) || b.weight - a.weight || a.pageId.localeCompare(b.pageId));
    return { items: items.slice(0, limit) };
  }

  async graph(
    user: AuthUser,
    opts: { spaceIds?: string[]; limit?: number; kinds?: PageEdgeKind[] },
  ): Promise<GraphPayload> {
    const limit = Math.min(Math.max(opts.limit ?? 300, 20), GRAPH_NODE_LIMIT);
    const spaces = await this.acl.visibleSpaceIds(user);
    const scoped = opts.spaceIds?.length ? spaces.filter((id) => opts.spaceIds!.includes(id)) : spaces;
    if (scoped.length === 0) return { nodes: [], edges: [], clusters: [], truncated: false };
    const visibleSql = this.acl.visiblePagesSql(user, scoped);
    if (!visibleSql) return { nodes: [], edges: [], clusters: [], truncated: false };

    const rows = await this.prisma.$queryRaw<
      { id: string; title: string; type: string; space_id: string; space_name: string; chunks: bigint; summary: string | null }[]
    >`
      WITH vis AS (${visibleSql})
      SELECT p.id, p.title, p.type, p.space_id, s.name AS space_name,
             (SELECT count(*) FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version) AS chunks,
             (SELECT left(regexp_replace(c.text, '\\s+', ' ', 'g'), 240)
                FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version
               ORDER BY c.ordinal LIMIT 1) AS summary
      FROM vis v
      JOIN pages p ON p.id = v.page_id AND p.deleted_at IS NULL
      JOIN spaces s ON s.id = p.space_id
      ORDER BY p.updated_at DESC, p.id
      LIMIT ${limit}`;
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) return { nodes: [], edges: [], clusters: [], truncated: false };

    const kinds = opts.kinds?.length ? opts.kinds : (["link", "semantic", "topic"] as PageEdgeKind[]);
    const edgeRows = await this.prisma.$queryRaw<
      { a: string; b: string; kind: PageEdgeKind; kinds: PageEdgeKind[]; weight: number; tier: PageEdgeTier; via: string[] }[]
    >`
      WITH filtered AS (
        SELECT src_page_id, dst_page_id, kind, weight, tier, via,
               least(src_page_id, dst_page_id)::uuid AS a,
               greatest(src_page_id, dst_page_id)::uuid AS b
        FROM page_edges
        WHERE src_page_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          AND dst_page_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          AND kind IN (${Prisma.join(kinds.map((k) => Prisma.sql`${k}`))})
      ), pair_kinds AS (
        SELECT a, b, array_agg(DISTINCT kind) AS kinds FROM filtered GROUP BY a, b
      ), ranked AS (
        -- 页对代表行：先按定级（direct > cross_level > indirect > candidate），再按原 kind 优先级。
        -- 全库当前只有 candidate，故与改动前取数一致；K4 定级后高定级行代表该页对。
        SELECT f.*, row_number() OVER (
          PARTITION BY a, b
          ORDER BY CASE tier WHEN 'direct' THEN 0 WHEN 'cross_level' THEN 1 WHEN 'indirect' THEN 2 ELSE 3 END,
                   CASE kind WHEN 'link' THEN 0 WHEN 'semantic' THEN 1 ELSE 2 END,
                   weight DESC, src_page_id, dst_page_id
        ) AS rn
        FROM filtered f
      )
      SELECT r.a, r.b, r.kind, pk.kinds, r.weight, r.tier, r.via
      FROM ranked r JOIN pair_kinds pk ON pk.a = r.a AND pk.b = r.b
      WHERE r.rn = 1
      ORDER BY r.weight DESC, r.a, r.b
      LIMIT ${GRAPH_EDGE_LIMIT + 1}`;
    const capped = edgeRows.length > GRAPH_EDGE_LIMIT;
    const visibleEdges = capped ? edgeRows.slice(0, GRAPH_EDGE_LIMIT) : edgeRows;

    const degree = new Map<string, number>();
    const adjacency = new Map<string, Set<string>>();
    for (const id of ids) adjacency.set(id, new Set());
    for (const e of visibleEdges) {
      degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
      degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
      adjacency.get(e.a)?.add(e.b);
      adjacency.get(e.b)?.add(e.a);
    }

    const labels = labelPropagation(adjacency);
    const clusters = await this.clusterLabels(labels, rows.map((r) => ({ id: r.id, spaceName: r.space_name })));

    return {
      nodes: rows.map((r) => ({
        id: r.id,
        title: r.title,
        type: r.type,
        spaceId: r.space_id,
        spaceName: r.space_name,
        chunks: Number(r.chunks),
        degree: degree.get(r.id) ?? 0,
        clusterId: labels.get(r.id) ?? r.id,
        summary: r.summary ?? "",
      })),
      edges: visibleEdges.map((e) => ({
        from: e.a,
        to: e.b,
        kind: e.kind,
        kinds: e.kinds,
        weight: Number(e.weight),
        tier: e.tier,
        via: e.via ?? [],
      })),
      clusters,
      truncated: rows.length >= limit || capped,
    };
  }

  /**
   * 话题视图的边级 ACL（提案 §3.1 五条规则里的 1/2/4）：
   * 边要 `support_docs` 里至少一篇可见；话题 0 篇可见文档即不出现；度只在过滤后的子图上算。
   */
  async topicGraph(user: AuthUser, opts: { spaceIds?: string[]; limit?: number }): Promise<TopicGraphPayload> {
    const limit = Math.min(Math.max(opts.limit ?? 300, 20), GRAPH_NODE_LIMIT);
    const spaces = await this.acl.visibleSpaceIds(user);
    const scoped = opts.spaceIds?.length ? spaces.filter((id) => opts.spaceIds!.includes(id)) : spaces;
    if (scoped.length === 0) return { nodes: [], edges: [], truncated: false };
    const visibleSql = this.acl.visiblePagesSql(user, scoped);
    if (!visibleSql) return { nodes: [], edges: [], truncated: false };

    const nodeRows = await this.prisma.$queryRaw<
      { id: string; name: string; level: string; space_id: string; space_name: string; merged_into: string | null; docs: number; core_docs: number }[]
    >`
      WITH vis AS (${visibleSql}),
      td AS (
        SELECT d.topic_id, d.page_id, d.core
          FROM kg_topic_docs d
          JOIN pages p ON p.id = d.page_id AND p.deleted_at IS NULL AND p.space_id = ANY(${scoped}::uuid[])
         WHERE d.page_id IN (SELECT page_id FROM vis)
      )
      SELECT t.id, t.name, t.level, t.space_id, s.name AS space_name, t.merged_into,
             count(*)::int AS docs,
             count(*) FILTER (WHERE td.core)::int AS core_docs
        FROM td
        JOIN kg_topics t ON t.id = td.topic_id AND t.status = 'active'
        JOIN spaces s ON s.id = t.space_id
       GROUP BY t.id, t.name, t.level, t.space_id, s.name, t.merged_into
       ORDER BY count(*) FILTER (WHERE td.core) DESC, count(*) DESC, t.name
       LIMIT ${limit}`;
    const ids = nodeRows.map((r) => r.id);
    if (!ids.length) return { nodes: [], edges: [], truncated: false };

    const edgeRows = await this.prisma.$queryRaw<
      { a: string; b: string; kind: string; weight: number; via: string[]; support: number }[]
    >`
      WITH vis AS (${visibleSql})
      SELECT least(e.src_topic_id, e.dst_topic_id)::uuid AS a,
             greatest(e.src_topic_id, e.dst_topic_id)::uuid AS b,
             e.kind, e.weight, e.via, cardinality(e.support_docs)::int AS support
        FROM kg_topic_edges e
       WHERE e.src_topic_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
         AND e.dst_topic_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
         AND EXISTS (SELECT 1 FROM unnest(e.support_docs) d WHERE d IN (SELECT page_id FROM vis))
       ORDER BY e.weight DESC, e.src_topic_id, e.dst_topic_id
       LIMIT ${GRAPH_EDGE_LIMIT + 1}`;
    const capped = edgeRows.length > GRAPH_EDGE_LIMIT;
    const edges = capped ? edgeRows.slice(0, GRAPH_EDGE_LIMIT) : edgeRows;

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
      degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
    }
    return {
      nodes: nodeRows.map((r) => ({
        id: r.id,
        name: r.name,
        level: r.level,
        spaceId: r.space_id,
        spaceName: r.space_name,
        docs: r.docs,
        coreDocs: r.core_docs,
        degree: degree.get(r.id) ?? 0,
        mergedInto: r.merged_into,
      })),
      edges: edges.map((e) => ({ from: e.a, to: e.b, kind: e.kind, weight: Number(e.weight), via: e.via ?? [], support: e.support })),
      truncated: nodeRows.length >= limit || capped,
    };
  }

  private async crossSpace(): Promise<boolean> {
    return (await this.settings.get()).graph.crossSpace;
  }

  private async keywordsFor(tx: Prisma.TransactionClient, pageId: string, indexVersion: number): Promise<string[]> {
    const rows = await tx.$queryRaw<{ w: string; n: number }[]>`
      SELECT w, count(*)::int AS n FROM (
        SELECT unnest(tsvector_to_array(to_tsvector('jiebacfg', text))) AS w
        FROM chunks WHERE page_id = ${pageId}::uuid AND index_version = ${indexVersion}
      ) t
      WHERE length(w) >= 2
      GROUP BY w
      ORDER BY n DESC, w
      LIMIT ${KEYWORD_POOL}`;
    const out: string[] = [];
    for (const row of rows) {
      if (KEYWORD_STOP.has(row.w) || /^\d+\.?$/.test(row.w)) continue;
      out.push(row.w);
      if (out.length >= KEYWORD_LIMIT) break;
    }
    return out;
  }

  private async semanticEdges(tx: Prisma.TransactionClient, pageId: string, cross: boolean): Promise<Array<{ dst_page_id: string }>> {
    return tx.$queryRaw<{ dst_page_id: string }[]>`
      WITH me AS (
        SELECT pv.embedding, p.space_id FROM page_vectors pv JOIN pages p ON p.id = pv.page_id
        WHERE pv.page_id = ${pageId}::uuid
      ), ranked AS (
        SELECT pv.page_id AS dst_page_id,
               round((1 - (pv.embedding <=> me.embedding))::numeric, 4)::double precision AS weight,
               row_number() OVER (ORDER BY pv.embedding <=> me.embedding, pv.page_id) AS rn
        FROM page_vectors pv
        JOIN pages p ON p.id = pv.page_id AND p.deleted_at IS NULL AND pv.index_version = p.index_version
        CROSS JOIN me
        WHERE pv.page_id <> ${pageId}::uuid
          AND (${cross}::boolean OR p.space_id = me.space_id)
          AND 1 - (pv.embedding <=> me.embedding) >= ${SEMANTIC_MIN}::double precision
      )
      INSERT INTO page_edges (id, src_page_id, dst_page_id, kind, weight, tier)
      SELECT gen_random_uuid(), ${pageId}::uuid, dst_page_id, 'semantic', weight, 'candidate' FROM ranked
      WHERE rn <= ${SEMANTIC_TOP}
      -- 同事务显式落 candidate：定级行由话题重算拥有，这里只刷新权重，不把已定级的打回原形。
      ON CONFLICT (src_page_id, dst_page_id, kind) DO UPDATE
        SET weight = EXCLUDED.weight, computed_at = now()
      RETURNING dst_page_id`;
  }

  private async topicEdges(
    tx: Prisma.TransactionClient,
    pageId: string,
    spaceId: string,
    keywords: string[],
    cross: boolean,
  ): Promise<string[]> {
    if (keywords.length === 0) return [];
    const mine = new Set(keywords);
    const others = await tx.$queryRaw<{ page_id: string; keywords: string[] }[]>`
      SELECT pv.page_id, pv.keywords
      FROM page_vectors pv JOIN pages p ON p.id = pv.page_id
      WHERE pv.page_id <> ${pageId}::uuid AND p.deleted_at IS NULL
        AND pv.index_version = p.index_version
        AND (${cross}::boolean OR p.space_id = ${spaceId}::uuid)`;
    const scored: { id: string; sim: number; shared: string[] }[] = [];
    for (const other of others) {
      const theirs = new Set(other.keywords ?? []);
      if (theirs.size === 0) continue;
      const shared = [...mine].filter((k) => theirs.has(k));
      const union = new Set([...mine, ...theirs]).size;
      if (shared.length < TOPIC_MIN_SHARED || union === 0) continue;
      const sim = shared.length / union;
      if (sim >= TOPIC_MIN) scored.push({ id: other.page_id, sim, shared });
    }
    scored.sort((a, b) => b.sim - a.sim || a.id.localeCompare(b.id));
    for (const item of scored.slice(0, TOPIC_TOP)) {
      await tx.$executeRaw`
        INSERT INTO page_edges (id, src_page_id, dst_page_id, kind, weight, tier, evidence)
        VALUES (gen_random_uuid()::uuid, ${pageId}::uuid, ${item.id}::uuid, 'topic',
                ${Number(item.sim.toFixed(4))}, 'candidate', ${JSON.stringify({ keywords: item.shared })}::jsonb)
        ON CONFLICT (src_page_id, dst_page_id, kind) DO UPDATE
          SET weight = EXCLUDED.weight, evidence = EXCLUDED.evidence, computed_at = now()`;
    }
    return scored.slice(0, TOPIC_TOP).map((item) => item.id);
  }

  private async rebuildLinkEdges(tx: Prisma.TransactionClient, cross: boolean): Promise<void> {
    await tx.$executeRaw`DELETE FROM page_edges WHERE kind = 'link'`;
    await tx.$executeRaw`
      WITH refs AS (
        SELECT DISTINCT p.id AS src, p.space_id, btrim(m[1]) AS title
        FROM pages p
        CROSS JOIN LATERAL regexp_matches(coalesce(p.content->>'markdown', ''), '\\[\\[([^\\]\\n]{1,200})\\]\\]', 'g') AS m
        WHERE p.type = 'note' AND p.deleted_at IS NULL AND btrim(m[1]) <> ''
      ), targets AS (
        SELECT r.src, r.title, p.id AS dst
        FROM refs r JOIN pages p ON p.title = r.title AND p.deleted_at IS NULL
        WHERE ${cross}::boolean OR p.space_id = r.space_id
      ), unique_targets AS (
        SELECT src, title, min(dst::text)::uuid AS dst
        FROM targets WHERE src <> dst
        GROUP BY src, title HAVING count(*) = 1
      )
      INSERT INTO page_edges (id, src_page_id, dst_page_id, kind, weight, evidence)
      SELECT gen_random_uuid(), src, dst, 'link', 1, jsonb_build_object('title', title)
      FROM unique_targets
      ON CONFLICT (src_page_id, dst_page_id, kind) DO UPDATE
        SET evidence = EXCLUDED.evidence, computed_at = now()`;
  }

  private async clusterLabels(
    labels: Map<string, string>,
    nodes: { id: string; spaceName: string }[],
  ): Promise<Array<{ id: string; label: string; size: number }>> {
    const groups = new Map<string, string[]>();
    for (const [id, label] of labels) {
      const list = groups.get(label) ?? [];
      list.push(id);
      groups.set(label, list);
    }
    const ids = nodes.map((n) => n.id);
    const vecRows = await this.prisma.$queryRaw<{ page_id: string; keywords: string[] }[]>`
      SELECT page_id, keywords FROM page_vectors
      WHERE page_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`;
    const kwById = new Map(vecRows.map((r) => [r.page_id, r.keywords ?? []]));
    const spaceName = new Map(nodes.map((n) => [n.id, n.spaceName]));
    const out: Array<{ id: string; label: string; size: number }> = [];
    for (const [label, members] of groups) {
      const freq = new Map<string, number>();
      for (const m of members) for (const k of kwById.get(m) ?? []) freq.set(k, (freq.get(k) ?? 0) + 1);
      const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 2);
      out.push({
        id: label,
        label: top.length ? top.map((t) => t[0]).join("·") : spaceName.get(members[0]!) ?? "未分类",
        size: members.length,
      });
    }
    out.sort((a, b) => b.size - a.size || a.id.localeCompare(b.id));
    return out;
  }
}

function labelPropagation(adjacency: Map<string, Set<string>>): Map<string, string> {
  const labels = new Map<string, string>();
  for (const id of adjacency.keys()) labels.set(id, id);
  for (let round = 0; round < 12; round++) {
    let changed = false;
    for (const [id, neighbors] of adjacency) {
      if (neighbors.size === 0) continue;
      const count = new Map<string, number>();
      for (const n of neighbors) {
        const label = labels.get(n)!;
        count.set(label, (count.get(label) ?? 0) + 1);
      }
      const best = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
      if (labels.get(id) !== best) {
        labels.set(id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return labels;
}
