import { ConflictException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  embedTexts,
  KNOWLEDGE_EXTRACTOR_VERSION,
  KNOWLEDGE_PROMPT_VERSION,
  KNOWLEDGE_SCHEMA_VERSION,
  uuidv7,
  type KnowledgeJobData,
} from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { ModelGatewayService, type ResolvedRoute } from "../model/model-gateway.service";
import { KnowledgeProducer } from "./knowledge.producer";
import { knowledgeRelationKey } from "./knowledge-keys";
import {
  KnowledgeExtractor,
  codePointSlice,
  normalizeKnowledgeName,
  selectKnowledgeChunks,
  KnowledgeNoEvidenceError,
  type ExtractedKnowledgeNode,
  type ExtractedKnowledgeRelation,
  type KnowledgeChunk,
} from "./knowledge-extractor";
import { KnowledgeTruncationError } from "./llm-json";

interface PageSnapshot {
  id: string;
  space_id: string;
  revision: number;
  index_version: number;
  indexed_revision: number | null;
  content_hash: string;
  deleted_at: Date | null;
}

interface RunStats {
  mode?: "full" | "incremental";
  pageCount?: number;
  clonedNodes?: number;
  clonedEvidence?: number;
  clonedRelations?: number;
  selectedChunks?: number;
  inputTokens?: number;
  outputTokens?: number;
  nodes?: number;
  relations?: number;
  extractedNodes?: number;
  extractedRelations?: number;
  embeddedNodes?: number;
  skippedPages?: number;
  failedPages?: number;
  dispatchAttempt?: number;
  executionAttempts?: number;
  [key: string]: unknown;
}

function compatibleKnowledgeSense(left: string, right: string): boolean {
  const a = normalizeKnowledgeName(left);
  const b = normalizeKnowledgeName(right);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const categories = ["型号", "组件", "接口", "标准", "参数", "方法", "概念", "设备", "平台", "系统", "服务", "协议", "语言", "物种", "版本", "指标"];
  return categories.some((category) => a.includes(category) && b.includes(category));
}

@Injectable()
export class KnowledgeService {
  private readonly log = new Logger(KnowledgeService.name);
  private dirtySpaceCursor = "00000000-0000-0000-0000-000000000000";

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: ModelGatewayService,
    private readonly producer: KnowledgeProducer,
  ) {}

  async requestBuild(spaceId: string, opts?: { full?: boolean; trigger?: "manual" | "index" | "restore"; resetRetry?: boolean }): Promise<string> {
    if (!env.knowledge.enabled) throw new ServiceUnavailableException("知识点图谱已停用");
    const runId = randomUUID();
    const full = opts?.full === true;
    const trigger = opts?.trigger ?? "manual";
    const resetRetry = opts?.resetRetry === true;
    const maxAttempts = Math.max(1, env.knowledge.maxAttempts);
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM spaces WHERE id = ${spaceId}::uuid FOR UPDATE`;
      const active = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId } });
      const running = await tx.knowledgeGraphRun.findFirst({
        where: { spaceId, status: { in: ["queued", "running"] } },
        select: { id: true },
      });
      if (running) throw new ConflictException(`空间已有进行中的知识图谱任务：${running.id}`);

      const mode: "full" | "incremental" = full || !active?.activeRunId ? "full" : "incremental";
      const ontologyId = active?.activeOntologyId ?? (await tx.knowledgeOntology.findFirst({ where: { spaceId, status: "published" }, orderBy: { version: "desc" }, select: { id: true } }))?.id;
      if (!ontologyId) throw new Error("空间尚未发布知识本体");
      const pages = mode === "full"
        ? await tx.$queryRaw<PageSnapshot[]>`
            SELECT id, space_id, revision, index_version, indexed_revision,
                   encode(sha256(convert_to(content::text, 'UTF8')), 'hex') AS content_hash,
                   deleted_at
              FROM pages
             WHERE space_id = ${spaceId}::uuid
             ORDER BY id`
        : await tx.$queryRaw<PageSnapshot[]>`
            SELECT p.id, p.space_id, p.revision, p.index_version, p.indexed_revision,
                   encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex') AS content_hash,
                   p.deleted_at
              FROM pages p
              JOIN knowledge_dirty_pages d ON d.page_id = p.id
             WHERE p.space_id = ${spaceId}::uuid AND d.space_id = ${spaceId}::uuid
               AND ${resetRetry ? Prisma.sql`TRUE` : Prisma.sql`(d.attempts < ${maxAttempts} AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now()))`}
             ORDER BY p.id`;

      const stats: RunStats = { mode, pageCount: pages.length };
      await tx.knowledgeGraphRun.create({
        data: {
          id: runId,
          spaceId,
          ontologyId,
          baseRunId: mode === "incremental" ? active?.activeRunId ?? null : null,
          trigger,
          baseGeneration: 0n,
          status: "queued",
          extractorVersion: KNOWLEDGE_EXTRACTOR_VERSION,
          promptVersion: KNOWLEDGE_PROMPT_VERSION,
          schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
          stats: stats as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.$executeRaw`
        UPDATE knowledge_graph_runs
           SET base_generation = s.graph_generation
          FROM spaces s
         WHERE knowledge_graph_runs.id = ${runId}::uuid AND s.id = ${spaceId}::uuid`;
      if (pages.length) {
        await tx.knowledgeRunPage.createMany({
          data: pages.map((p) => ({
            runId,
            pageId: p.id,
            pageRevision: p.revision,
            indexVersion: p.index_version,
            contentHash: p.content_hash,
          })),
        });
      }
      if (resetRetry) {
        await tx.$executeRaw`
          UPDATE knowledge_dirty_pages d SET attempts = 0, next_attempt_at = NULL
           WHERE EXISTS (SELECT 1 FROM knowledge_run_pages rp WHERE rp.run_id = ${runId}::uuid AND rp.page_id = d.page_id)`;
      }
      await tx.knowledgeGraphPublication.upsert({
        where: { spaceId },
        create: { spaceId, activeRunId: active?.activeRunId ?? null, activeOntologyId: ontologyId },
        update: {},
      });
    });
    await this.producer.enqueue({ runId, attempt: 0 });
    return runId;
  }

  async process(job: KnowledgeJobData): Promise<void> {
    if (!env.knowledge.enabled) return;
    const leaseToken = randomUUID();
    const claimed = await this.prisma.$executeRaw`
      UPDATE knowledge_graph_runs
         SET status = 'running', lease_token = ${leaseToken}::uuid,
             lease_until = now() + make_interval(secs => ${env.knowledge.leaseMs / 1000}),
             heartbeat_at = now(), started_at = COALESCE(started_at, now()), error_message = NULL,
             stats = jsonb_set(COALESCE(stats, '{}'::jsonb), '{executionAttempts}',
               to_jsonb(COALESCE((stats->>'executionAttempts')::integer, 0) + 1))
       WHERE id = ${job.runId}::uuid
         AND status IN ('queued','running','failed')
         AND EXISTS (SELECT 1 FROM knowledge_ontologies o WHERE o.id = knowledge_graph_runs.ontology_id AND o.status = 'published')
         AND COALESCE((stats->>'executionAttempts')::integer,
           CASE WHEN started_at IS NOT NULL THEN 2 ELSE 0 END) < 2
         AND (lease_until IS NULL OR lease_until <= now())`;
    if (claimed !== 1) return;
    await this.prisma.$executeRaw`
      UPDATE knowledge_run_pages
         SET status = CASE WHEN status IN ('extracting','failed') THEN 'pending' ELSE status END,
             retry_deferred_at = NULL, updated_at = now()
       WHERE run_id = ${job.runId}::uuid
         AND (retry_deferred_at IS NOT NULL OR status IN ('extracting','failed'))`;

    const run = await this.prisma.knowledgeGraphRun.findUnique({ where: { id: job.runId } });
    if (!run) return;
    const stats = (run.stats ?? {}) as RunStats;
    let lostLease = false;
    const ctrl = new AbortController();
    const heartbeat = setInterval(() => {
      this.heartbeat(job.runId, leaseToken).then((ok) => {
        if (!ok) {
          lostLease = true;
          ctrl.abort();
        }
      }).catch((err) => {
        this.log.warn(`知识图谱心跳失败 run=${job.runId}: ${String(err)}`);
        lostLease = true;
        ctrl.abort();
      });
    }, Math.max(5_000, Math.floor(env.knowledge.leaseMs / 3)));
    heartbeat.unref?.();

    try {
      const route = await this.gateway.resolve("space", run.spaceId, "knowledge_extract", { spaceIds: [run.spaceId] });
      const bound = await this.prisma.$executeRaw`
        UPDATE knowledge_graph_runs
           SET model_provider_id = ${route.providerId}::uuid, model_name = ${route.model}
         WHERE id = ${job.runId}::uuid AND lease_token = ${leaseToken}::uuid AND lease_until > now()`;
      if (bound !== 1) throw new Error("知识图谱租约已失效");
      if (run.baseRunId) {
        const cloned = await this.cloneBase(job.runId, run.baseRunId, leaseToken);
        stats.clonedNodes = cloned.nodes;
        stats.clonedEvidence = cloned.evidence;
        stats.clonedRelations = cloned.relations;
      }

      const pageRows = await this.prisma.knowledgeRunPage.findMany({
        where: { runId: job.runId, status: { in: ["pending", "extracting"] } },
        orderBy: { pageId: "asc" },
      });
      stats.selectedChunks ??= 0;
      stats.inputTokens ??= 0;
      stats.outputTokens ??= 0;
      stats.nodes ??= 0;
      stats.relations ??= 0;
      stats.embeddedNodes ??= 0;
      stats.skippedPages ??= 0;
      stats.failedPages = 0;
      for (const row of pageRows) {
        if (lostLease || ctrl.signal.aborted) throw new Error("知识图谱租约已失效");
        await this.processPage(job.runId, row.pageId, route, leaseToken, stats, ctrl.signal);
      }
      if (lostLease || ctrl.signal.aborted) throw new Error("知识图谱租约已失效");
      await this.publish(job.runId, leaseToken, stats);
    } catch (err) {
      if (!lostLease) {
        await this.deferRunPages(job.runId, undefined, leaseToken);
        await this.prisma.$executeRaw`
          UPDATE knowledge_graph_runs
             SET status = 'failed', error_message = ${String(err).slice(0, 2000)}, finished_at = now(),
                 lease_token = NULL, lease_until = NULL, heartbeat_at = now(), stats = ${JSON.stringify(stats)}::jsonb
           WHERE id = ${job.runId}::uuid AND lease_token = ${leaseToken}::uuid AND lease_until > now()`;
      }
      throw err;
    } finally {
      clearInterval(heartbeat);
      ctrl.abort();
    }
  }

  private async heartbeat(runId: string, leaseToken: string): Promise<boolean> {
    const n = await this.prisma.$executeRaw`
      UPDATE knowledge_graph_runs SET heartbeat_at = now(), lease_until = now() + make_interval(secs => ${env.knowledge.leaseMs / 1000})
       WHERE id = ${runId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_until > now()`;
    return n === 1;
  }

  private async processPage(
    runId: string,
    pageId: string,
    route: ResolvedRoute,
    leaseToken: string,
    stats: RunStats,
    signal: AbortSignal,
  ): Promise<void> {
    const claimed = await this.prisma.$executeRaw`
      UPDATE knowledge_run_pages SET status = 'extracting', updated_at = now(), error_message = NULL
       WHERE run_id = ${runId}::uuid AND page_id = ${pageId}::uuid AND status IN ('pending','extracting')`;
    if (claimed !== 1) return;
    try {
      const rows = await this.prisma.$queryRaw<PageSnapshot[]>`
        SELECT p.id, p.space_id, p.revision, p.index_version, p.indexed_revision,
               encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex') AS content_hash,
               p.deleted_at
          FROM pages p
          JOIN knowledge_run_pages rp ON rp.page_id = p.id AND rp.run_id = ${runId}::uuid
         WHERE p.id = ${pageId}::uuid`;
      const page = rows[0];
      if (!page) throw new Error("图谱页面快照缺失");
      const current = await this.prisma.knowledgeRunPage.findUnique({
        where: { runId_pageId: { runId, pageId } },
      });
      if (!current || page.revision !== current.pageRevision || page.index_version !== current.indexVersion || page.content_hash !== current.contentHash) {
        throw new Error("页面在知识抽取期间已变化，请重新构建");
      }
      if (page.deleted_at) {
        await this.clearRunPageEvidence(runId, pageId, leaseToken);
        await this.markPage(runId, pageId, "removed", leaseToken);
        return;
      }
      const chunks = await this.prisma.chunk.findMany({
        where: { pageId, indexVersion: page.index_version },
        orderBy: { ordinal: "asc" },
      });
      if (page.indexed_revision !== page.revision) {
        throw new Error("当前页面修订尚未完成索引，请等待索引后重试");
      }
      if (!chunks.length) {
        await this.clearRunPageEvidence(runId, pageId, leaseToken);
        await this.markPage(runId, pageId, "skipped", leaseToken, "当前索引版本没有可抽取文本");
        stats.skippedPages = (stats.skippedPages ?? 0) + 1;
        return;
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
      const selected = selectKnowledgeChunks(prepared, env.knowledge.maxChunks, env.knowledge.maxTokens);
      const selectedTokens = selected.reduce((sum, c) => sum + c.tokenCount, 0);
      const result = await new KnowledgeExtractor(route).extract(
        chunks.find((c) => c.title)?.title ?? pageId,
        selected,
        signal,
      );
      if (result.relationsTruncated) {
        this.log.warn(`关系抽取截断，本页只保留知识点 run=${runId} page=${pageId}`);
      }
      stats.selectedChunks = (stats.selectedChunks ?? 0) + selected.length;
      stats.inputTokens = (stats.inputTokens ?? 0) + result.usage.inputTokens;
      stats.outputTokens = (stats.outputTokens ?? 0) + result.usage.outputTokens;
      stats.extractedNodes = (stats.extractedNodes ?? 0) + result.nodes.length;
      stats.extractedRelations = (stats.extractedRelations ?? 0) + result.relations.length;
      if (!result.nodes.length) {
        await this.clearRunPageEvidence(runId, pageId, leaseToken);
        await this.markPage(runId, pageId, "skipped", leaseToken, "未抽取到合格知识点");
        stats.skippedPages = (stats.skippedPages ?? 0) + 1;
        return;
      }
      const embeddings = await this.embedNodes(result.nodes).catch((err) => {
        this.log.warn(`知识点嵌入失败 run=${runId} page=${pageId}: ${String(err)}`);
        return { vectors: [] as number[][], model: null as string | null };
      });
      const persisted = await this.persistPage(runId, page, prepared, result.nodes, result.relations, embeddings.vectors, embeddings.model, leaseToken);
      stats.nodes = (stats.nodes ?? 0) + persisted.nodes;
      stats.relations = (stats.relations ?? 0) + persisted.relations;
      stats.embeddedNodes = (stats.embeddedNodes ?? 0) + persisted.embedded;
      await this.markPage(runId, pageId, "extracted", leaseToken, undefined, selected.length, selectedTokens);
    } catch (err) {
      if (err instanceof KnowledgeTruncationError || err instanceof KnowledgeNoEvidenceError) {
        // 截断塌缩是模型侧偶发、无证据是本页确实没有可支撑的知识点，两者重试与下一轮都不会变好；
        // 按「本页无知识点」跳过，不让一页把整个空间的发布钉死（实测一张 jpg 让全量重抽连烧 3 轮）。
        await this.clearRunPageEvidence(runId, pageId, leaseToken);
        await this.markPage(
          runId,
          pageId,
          "skipped",
          leaseToken,
          err instanceof KnowledgeNoEvidenceError ? "本页没有可支撑证据的知识点，本轮跳过" : "模型输出截断且无法解析，本轮跳过该页",
        );
        stats.skippedPages = (stats.skippedPages ?? 0) + 1;
        this.log.warn(`知识抽取页跳过 run=${runId} page=${pageId}: ${String(err)}`);
        return;
      }
      stats.failedPages = (stats.failedPages ?? 0) + 1;
      await this.markPage(runId, pageId, "failed", leaseToken, String(err).slice(0, 2000));
      await this.deferRunPages(runId, pageId, leaseToken);
      this.log.warn(`知识抽取页失败 run=${runId} page=${pageId}: ${String(err)}`);
    }
  }

  private async deferRunPages(runId: string, pageId?: string, leaseToken?: string): Promise<void> {
    const maxAttempts = Math.max(1, env.knowledge.maxAttempts);
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        WITH candidates AS (
          UPDATE knowledge_run_pages rp
             SET retry_deferred_at = now(), updated_at = now()
           WHERE rp.run_id = ${runId}::uuid AND rp.retry_deferred_at IS NULL
             AND EXISTS (
               SELECT 1 FROM knowledge_graph_runs r WHERE r.id = rp.run_id
                 AND (${leaseToken ?? null}::uuid IS NULL OR (r.lease_token = ${leaseToken ?? null}::uuid AND r.lease_until > now()))
             )
             AND ${pageId
               ? Prisma.sql`rp.page_id = ${pageId}::uuid AND rp.status = 'failed'`
               : Prisma.sql`TRUE`}
           RETURNING rp.page_id, rp.page_revision, rp.index_version, rp.content_hash
        )
        INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
        SELECT c.page_id, p.space_id, c.page_revision, c.index_version, c.content_hash, 'extract_failed',
               1,
               CASE WHEN ${maxAttempts} <= 1 THEN NULL ELSE now() + interval '30 seconds' END,
               now()
          FROM candidates c JOIN pages p ON p.id = c.page_id
        ON CONFLICT (page_id) DO UPDATE SET
          page_revision = EXCLUDED.page_revision,
          index_version = EXCLUDED.index_version,
          content_hash = EXCLUDED.content_hash,
          reason = CASE WHEN knowledge_dirty_pages.reason = 'index_failed' THEN knowledge_dirty_pages.reason ELSE EXCLUDED.reason END,
          attempts = CASE
            WHEN (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version, knowledge_dirty_pages.content_hash)
               = (EXCLUDED.page_revision, EXCLUDED.index_version, EXCLUDED.content_hash)
            THEN LEAST(knowledge_dirty_pages.attempts + 1, ${maxAttempts})
            ELSE 1
          END,
          next_attempt_at = CASE
            WHEN (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version, knowledge_dirty_pages.content_hash)
               = (EXCLUDED.page_revision, EXCLUDED.index_version, EXCLUDED.content_hash)
             AND LEAST(knowledge_dirty_pages.attempts + 1, ${maxAttempts}) >= ${maxAttempts} THEN NULL
            WHEN (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version, knowledge_dirty_pages.content_hash)
               = (EXCLUDED.page_revision, EXCLUDED.index_version, EXCLUDED.content_hash)
            THEN now() + make_interval(secs => LEAST(30 * power(2, knowledge_dirty_pages.attempts), 21600)::integer)
            WHEN ${maxAttempts} <= 1 THEN NULL
            ELSE now() + interval '30 seconds'
          END,
          dirty_at = now()
        WHERE (knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version)
             < (EXCLUDED.page_revision, EXCLUDED.index_version)
           OR ((knowledge_dirty_pages.page_revision, knowledge_dirty_pages.index_version, knowledge_dirty_pages.content_hash)
             = (EXCLUDED.page_revision, EXCLUDED.index_version, EXCLUDED.content_hash))`;
    });
  }

  private async embedNodes(nodes: ExtractedKnowledgeNode[]): Promise<{ vectors: number[][]; model: string | null }> {
    const embeddingRoute = await this.gateway.resolve("global", "", "embedding");
    const vectors = await embedTexts(nodes.map((n) => `${n.name}\n${n.description}`), {
      baseUrl: embeddingRoute.baseUrl,
      fallbackBaseUrl: env.embed.fallbackBaseUrl,
      model: embeddingRoute.model,
      dim: env.embed.dim,
      timeoutMs: env.embed.indexTimeoutMs,
    });
    return { vectors, model: embeddingRoute.model };
  }

  private async persistPage(
    runId: string,
    page: PageSnapshot,
    chunks: KnowledgeChunk[],
    nodes: ExtractedKnowledgeNode[],
    relations: ExtractedKnowledgeRelation[],
    vectors: number[][],
    embedModel: string | null,
    leaseToken: string,
  ): Promise<{ nodes: number; relations: number; embedded: number }> {
    const chunkMap = new Map(chunks.map((c) => [c.id, c]));
    return this.prisma.$transaction(async (tx) => {
      const lease = await tx.$executeRaw`
        SELECT 1 FROM knowledge_graph_runs WHERE id = ${runId}::uuid AND status = 'running'
          AND lease_token = ${leaseToken}::uuid AND lease_until > now() FOR UPDATE`;
      if (lease !== 1) throw new Error("知识图谱租约已失效");
      await tx.$executeRaw`DELETE FROM knowledge_evidence WHERE run_id = ${runId}::uuid AND page_id = ${page.id}::uuid`;
      const nodeMap = new Map<string, { id: string; evidence: Map<string, string> }>();
      const evidenceFor = async (nodeId: string, span: ExtractedKnowledgeRelation["evidence"], confidence: number) => {
        const chunk = chunkMap.get(span.chunkId);
        if (!chunk) return null;
        const quote = codePointSlice(chunk.text, span.startOffset, span.endOffset);
        if (quote !== span.quote) throw new Error("知识点证据偏移不一致");
        const quoteHash = sha256(quote);
        const key = { runId, nodeId, pageId: page.id, quoteHash, startOffset: span.startOffset };
        let evidence = await tx.knowledgeEvidence.findUnique({ where: { runId_nodeId_pageId_quoteHash_startOffset: key } });
        evidence ??= await tx.knowledgeEvidence.create({
          data: {
            id: uuidv7(), runId, nodeId, pageId: page.id, chunkId: chunk.id,
            pageRevision: page.revision, indexVersion: page.index_version, contentHash: page.content_hash,
            quote, quoteHash, startOffset: span.startOffset, endOffset: span.endOffset,
            anchor: chunk.anchor as any, confidence,
          },
        });
        return evidence.id;
      };
      let embedded = 0;
      for (const [nodeIndex, node] of nodes.entries()) {
        const names = [node.normalizedName, ...node.aliases.map(normalizeKnowledgeName).filter(Boolean)];
        const named = await tx.knowledgeNode.findMany({
          where: { runId, type: node.type, normalizedName: node.normalizedName },
          include: { aliases: true },
          orderBy: { createdAt: "asc" },
        });
        const exact = named.find((candidate) => candidate.sense.trim() === node.sense.trim())
          ?? (named.length === 1 && compatibleKnowledgeSense(named[0]!.sense, node.sense) ? named[0]! : undefined);
        const candidates = exact ? [] : await tx.knowledgeNode.findMany({
          where: { runId, spaceId: page.space_id, type: node.type, sense: node.sense.trim(), OR: [
            { normalizedName: { in: names } },
            { aliases: { some: { normalizedAlias: { in: names } } } },
          ] },
          include: { aliases: true },
          orderBy: { createdAt: "asc" },
        });
        const existing = exact ?? (candidates.length === 1 ? candidates[0] : undefined);
        const saved = existing ?? await tx.knowledgeNode.create({
          data: {
            id: uuidv7(), runId, spaceId: page.space_id, type: node.type, name: node.name,
            normalizedName: node.normalizedName, sense: node.sense, description: node.description,
            createdInRunId: runId,
          },
        });
        if (existing && !existing.description && node.description) {
          await tx.knowledgeNode.update({ where: { id: saved.id }, data: { description: node.description } });
        }
        const vector = vectors[nodeIndex];
        if (vector?.length && embedModel) {
          await tx.$executeRaw`UPDATE knowledge_nodes SET embedding = ${`[${vector.join(",")}]`}::vector, embed_model = ${embedModel}, updated_at = now() WHERE id = ${saved.id}::uuid`;
          embedded++;
        }
        for (const alias of node.aliases) {
          const normalizedAlias = alias.normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/\s+/g, " ").trim();
          if (!normalizedAlias) continue;
          await tx.knowledgeNodeAlias.upsert({
            where: { nodeId_normalizedAlias: { nodeId: saved.id, normalizedAlias } },
            create: { id: uuidv7(), nodeId: saved.id, alias, normalizedAlias, createdInRunId: runId },
            update: {},
          });
        }
        const evidenceMap = new Map<string, string>();
        for (const span of node.evidence) {
          const evidenceId = await evidenceFor(saved.id, span, node.confidence);
          if (evidenceId) evidenceMap.set(span.chunkId, evidenceId);
        }
        nodeMap.set(node.key, { id: saved.id, evidence: evidenceMap });
      }

      let relationCount = 0;
      for (const rel of relations) {
        const src = nodeMap.get(rel.srcKey);
        const dst = nodeMap.get(rel.dstKey);
        if (!src || !dst || src.id === dst.id) continue;
        const srcEvidenceId = await evidenceFor(src.id, rel.evidence, rel.confidence);
        const dstEvidenceId = await evidenceFor(dst.id, rel.evidence, rel.confidence);
        if (!srcEvidenceId || !dstEvidenceId) continue;
        const relationKey = knowledgeRelationKey(page.space_id, src.id, dst.id, rel.type, rel.value, rel.unit, rel.condition);
        const existingRelation = await tx.knowledgeRelation.findFirst({
          where: { runId, srcNodeId: src.id, dstNodeId: dst.id, type: rel.type, value: rel.value, unit: rel.unit, condition: rel.condition },
          select: { relationKey: true },
        });
        const stableKey = existingRelation?.relationKey ?? relationKey;
        const saved = await tx.knowledgeRelation.upsert({
          where: { runId_relationKey: { runId, relationKey: stableKey } },
          create: {
            id: uuidv7(), runId, spaceId: page.space_id, srcNodeId: src.id, dstNodeId: dst.id,
            type: rel.type, relationKey, confidence: rel.confidence, value: rel.value,
            unit: rel.unit, condition: rel.condition,
          },
          update: { confidence: rel.confidence, value: rel.value, unit: rel.unit, condition: rel.condition },
        });
        const evidenceChunk = chunkMap.get(rel.evidence.chunkId);
        if (!evidenceChunk) continue;
        const quote = codePointSlice(evidenceChunk.text, rel.evidence.startOffset, rel.evidence.endOffset);
        if (quote !== rel.evidence.quote) throw new Error("关系证据偏移不一致");
        await tx.knowledgeRelationEvidence.upsert({
          where: { relationId_srcEvidenceId_dstEvidenceId: { relationId: saved.id, srcEvidenceId, dstEvidenceId } },
          create: {
            id: uuidv7(), relationId: saved.id, srcEvidenceId, dstEvidenceId,
            quote, quoteHash: sha256(quote), startOffset: rel.evidence.startOffset, endOffset: rel.evidence.endOffset,
          },
          update: {},
        });
        relationCount++;
      }
      return { nodes: nodeMap.size, relations: relationCount, embedded };
    }, { timeout: 120_000 });
  }

  private async clearRunPageEvidence(runId: string, pageId: string, leaseToken: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const lease = await tx.$executeRaw`
        SELECT 1 FROM knowledge_graph_runs WHERE id = ${runId}::uuid AND status = 'running'
          AND lease_token = ${leaseToken}::uuid AND lease_until > now() FOR UPDATE`;
      if (lease !== 1) throw new Error("知识图谱租约已失效");
      await tx.$executeRaw`DELETE FROM knowledge_evidence WHERE run_id = ${runId}::uuid AND page_id = ${pageId}::uuid`;
    });
  }

  private async markPage(
    runId: string,
    pageId: string,
    status: "extracted" | "skipped" | "removed" | "failed",
    leaseToken: string,
    errorMessage?: string,
    selectedChunks?: number,
    tokenBudget?: number,
  ): Promise<void> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const lease = await tx.$executeRaw`SELECT 1 FROM knowledge_graph_runs WHERE id = ${runId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_until > now() FOR UPDATE`;
      if (lease !== 1) return 0;
      return tx.$executeRaw`
        UPDATE knowledge_run_pages
           SET status = ${status}, error_message = ${errorMessage ?? null}, updated_at = now(),
               selected_chunks = COALESCE(${selectedChunks ?? null}, selected_chunks),
               token_budget = COALESCE(${tokenBudget ?? null}, token_budget)
         WHERE run_id = ${runId}::uuid AND page_id = ${pageId}::uuid`;
    });
    if (updated !== 1) throw new Error("知识图谱租约已失效");
  }

  private async cloneBase(runId: string, baseRunId: string, leaseToken: string): Promise<{ nodes: number; evidence: number; relations: number }> {
    return this.prisma.$transaction(async (tx) => {
      const lease = await tx.$executeRaw`SELECT 1 FROM knowledge_graph_runs WHERE id = ${runId}::uuid AND status = 'running' AND lease_token = ${leaseToken}::uuid AND lease_until > now() FOR UPDATE`;
      if (lease !== 1) throw new Error("知识图谱租约已失效");
      const [existingNodes, existingEvidence, existingRelations] = await Promise.all([
        tx.knowledgeNode.count({ where: { runId } }),
        tx.knowledgeEvidence.count({ where: { runId } }),
        tx.knowledgeRelation.count({ where: { runId } }),
      ]);
      if (existingNodes > 0 || existingEvidence > 0 || existingRelations > 0) {
        return { nodes: existingNodes, evidence: existingEvidence, relations: existingRelations };
      }
      await tx.$executeRaw`CREATE TEMP TABLE kh_clone_node_map (old_id uuid PRIMARY KEY, new_id uuid NOT NULL) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE kh_clone_evidence_map (old_id uuid PRIMARY KEY, new_id uuid NOT NULL) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE kh_clone_relation_map (old_id uuid PRIMARY KEY, new_id uuid NOT NULL) ON COMMIT DROP`;
      await tx.$executeRaw`
        INSERT INTO kh_clone_node_map (old_id, new_id)
        SELECT n.id, gen_random_uuid() FROM knowledge_nodes n WHERE n.run_id = ${baseRunId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO knowledge_nodes (id, run_id, space_id, type, name, normalized_name, sense, description,
          created_in_run_id, embedding, embed_model, created_at, updated_at)
        SELECT m.new_id, ${runId}::uuid, n.space_id, n.type, n.name, n.normalized_name, n.sense, n.description,
               n.created_in_run_id, n.embedding, n.embed_model, n.created_at, n.updated_at
          FROM knowledge_nodes n JOIN kh_clone_node_map m ON m.old_id = n.id`;
      await tx.$executeRaw`
        INSERT INTO knowledge_node_aliases (id, node_id, alias, normalized_alias, status, created_in_run_id, created_at)
        SELECT gen_random_uuid(), m.new_id, a.alias, a.normalized_alias, a.status, ${runId}::uuid, a.created_at
          FROM knowledge_node_aliases a JOIN kh_clone_node_map m ON m.old_id = a.node_id`;
      await tx.$executeRaw`
        INSERT INTO knowledge_node_reviews (node_id, run_id, status, reviewed_by, reviewed_at, note)
        SELECT m.new_id, ${runId}::uuid, nr.status, nr.reviewed_by, nr.reviewed_at, nr.note
          FROM knowledge_node_reviews nr JOIN kh_clone_node_map m ON m.old_id = nr.node_id
         WHERE nr.run_id = ${baseRunId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO kh_clone_evidence_map (old_id, new_id)
        SELECT e.id, gen_random_uuid() FROM knowledge_evidence e WHERE e.run_id = ${baseRunId}::uuid`;
      await tx.$executeRaw`
        INSERT INTO knowledge_evidence (id, run_id, node_id, page_id, chunk_id, page_revision, index_version,
          content_hash, quote, quote_hash, start_offset, end_offset, anchor, confidence, created_at)
        SELECT em.new_id, ${runId}::uuid, nm.new_id, e.page_id, e.chunk_id, e.page_revision, e.index_version,
               e.content_hash, e.quote, e.quote_hash, e.start_offset, e.end_offset, e.anchor, e.confidence, e.created_at
          FROM knowledge_evidence e
          JOIN kh_clone_evidence_map em ON em.old_id = e.id
          JOIN kh_clone_node_map nm ON nm.old_id = e.node_id`;
      await tx.$executeRaw`
        INSERT INTO kh_clone_relation_map (old_id, new_id)
        SELECT r.id, gen_random_uuid() FROM knowledge_relations r
         WHERE r.run_id = ${baseRunId}::uuid
           AND EXISTS (SELECT 1 FROM knowledge_relation_evidence re
                        JOIN kh_clone_evidence_map s ON s.old_id = re.src_evidence_id
                        JOIN kh_clone_evidence_map d ON d.old_id = re.dst_evidence_id
                       WHERE re.relation_id = r.id)`;
      await tx.$executeRaw`
        INSERT INTO knowledge_relations (id, run_id, space_id, src_node_id, dst_node_id, type, relation_key,
          confidence, value, unit, condition, created_at)
        SELECT rm.new_id, ${runId}::uuid, r.space_id, sm.new_id, dm.new_id, r.type, r.relation_key,
               r.confidence, r.value, r.unit, r.condition, r.created_at
          FROM knowledge_relations r
          JOIN kh_clone_relation_map rm ON rm.old_id = r.id
          JOIN kh_clone_node_map sm ON sm.old_id = r.src_node_id
          JOIN kh_clone_node_map dm ON dm.old_id = r.dst_node_id`;
      await tx.$executeRaw`
        INSERT INTO knowledge_relation_evidence (id, relation_id, src_evidence_id, dst_evidence_id,
          quote, quote_hash, start_offset, end_offset)
        SELECT gen_random_uuid(), rm.new_id, s.new_id, d.new_id, re.quote, re.quote_hash, re.start_offset, re.end_offset
          FROM knowledge_relation_evidence re
          JOIN kh_clone_relation_map rm ON rm.old_id = re.relation_id
          JOIN kh_clone_evidence_map s ON s.old_id = re.src_evidence_id
          JOIN kh_clone_evidence_map d ON d.old_id = re.dst_evidence_id`;
      await tx.$executeRaw`
        INSERT INTO knowledge_relation_reviews (relation_key, run_id, status, reviewed_by, reviewed_at, note)
        SELECT rr.relation_key, ${runId}::uuid, rr.status, rr.reviewed_by, rr.reviewed_at, rr.note
          FROM knowledge_relation_reviews rr
          JOIN kh_clone_relation_map rm ON rm.old_id = (
            SELECT r.id FROM knowledge_relations r WHERE r.run_id = ${baseRunId}::uuid AND r.relation_key = rr.relation_key
          )
         WHERE rr.run_id = ${baseRunId}::uuid`;
      const counts = await tx.$queryRaw<{ nodes: bigint; evidence: bigint; relations: bigint }[]>`
        SELECT (SELECT count(*) FROM kh_clone_node_map) AS nodes,
               (SELECT count(*) FROM kh_clone_evidence_map) AS evidence,
               (SELECT count(*) FROM kh_clone_relation_map) AS relations`;
      return { nodes: Number(counts[0]?.nodes ?? 0), evidence: Number(counts[0]?.evidence ?? 0), relations: Number(counts[0]?.relations ?? 0) };
    }, { timeout: 120_000 });
  }

  private async publish(runId: string, leaseToken: string, stats: RunStats): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const space = await tx.$queryRaw<{ id: string; graph_generation: bigint }[]>`
        SELECT id, graph_generation FROM spaces WHERE id = (
          SELECT space_id FROM knowledge_graph_runs WHERE id = ${runId}::uuid
        ) FOR UPDATE`;
      if (!space[0]) throw new Error("知识图谱空间不存在");
      await tx.$executeRaw`SELECT space_id FROM knowledge_graph_publications WHERE space_id = ${space[0].id}::uuid FOR UPDATE`;
      await tx.$executeRaw`SELECT id FROM knowledge_graph_runs WHERE id = ${runId}::uuid FOR UPDATE`;
      const run = await tx.knowledgeGraphRun.findUniqueOrThrow({ where: { id: runId } });
      if (run.leaseToken !== leaseToken || !run.leaseUntil || run.leaseUntil <= new Date()) throw new Error("知识图谱租约已失效");
      if (space[0].graph_generation !== run.baseGeneration) throw new Error("空间内容已变化，本次知识图谱已过期");
      const unfinished = await tx.knowledgeRunPage.count({ where: { runId, status: { in: ["pending", "extracting", "failed"] } } });
      if (unfinished) throw new Error(`仍有 ${unfinished} 个页面未完成知识抽取，失败页阻断发布`);
      await tx.$executeRaw`DELETE FROM knowledge_relations r WHERE r.run_id = ${runId}::uuid AND NOT EXISTS (SELECT 1 FROM knowledge_relation_evidence e WHERE e.relation_id = r.id)`;
      const counts = await tx.$queryRaw<{ nodes: bigint; relations: bigint; evidence: bigint }[]>`
        SELECT (SELECT count(DISTINCT node_id) FROM knowledge_evidence WHERE run_id = ${runId}::uuid) AS nodes,
               (SELECT count(*) FROM knowledge_relations WHERE run_id = ${runId}::uuid) AS relations,
               (SELECT count(*) FROM knowledge_evidence WHERE run_id = ${runId}::uuid) AS evidence`;
      stats.nodes = Number(counts[0]?.nodes ?? 0);
      stats.relations = Number(counts[0]?.relations ?? 0);
      stats.evidence = Number(counts[0]?.evidence ?? 0);
      await tx.$executeRaw`
        UPDATE knowledge_graph_runs SET status = 'published', finished_at = now(), lease_token = NULL, lease_until = NULL,
          heartbeat_at = now(), stats = ${JSON.stringify(stats)}::jsonb
         WHERE id = ${runId}::uuid AND lease_token = ${leaseToken}::uuid AND lease_until > now()`;
      await tx.knowledgeGraphPublication.upsert({
        where: { spaceId: run.spaceId },
        create: { spaceId: run.spaceId, activeRunId: runId, activeOntologyId: run.ontologyId },
        update: { activeRunId: runId, activeOntologyId: run.ontologyId },
      });
      await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${run.spaceId}::uuid`;
      // 收口只认 (revision, index_version)：正文任何写入都会抬 revision，这对元组就是内容帧。
      // 原先还要求 content_hash 相等，可脏行的指纹可能由别的写入方（补抽/回填种子）落库，
      // 与运行时的 sha256(content::text) 永不相等 —— 实测同一空间每 30 秒重起一轮全量抽取、
      // 永不收口（RedKite 页帧 2/1 完全相同，指纹 a9418c87… vs 当前 3f15e84a…）。
      await tx.$executeRaw`
        DELETE FROM knowledge_dirty_pages d
         WHERE EXISTS (SELECT 1 FROM knowledge_run_pages rp
                        WHERE rp.run_id = ${runId}::uuid AND rp.page_id = d.page_id
                          AND rp.status IN ('extracted','skipped','removed')
                          AND d.page_revision = rp.page_revision
                          AND d.index_version = rp.index_version)`;
      await tx.$executeRaw`UPDATE knowledge_graph_runs SET status = 'superseded' WHERE space_id = ${run.spaceId}::uuid AND id <> ${runId}::uuid AND status = 'published'`;
      if (env.knowledge.retainRuns > 0) {
        await tx.$executeRaw`
          CREATE TEMP TABLE kh_kg_retired_runs ON COMMIT DROP AS
          WITH ranked AS (
            SELECT id, row_number() OVER (
              PARTITION BY space_id ORDER BY (id = ${runId}::uuid) DESC, created_at DESC, id DESC
            ) AS rank
              FROM knowledge_graph_runs
             WHERE space_id = ${run.spaceId}::uuid AND status IN ('published','superseded','failed')
          )
          SELECT id FROM ranked WHERE rank > ${env.knowledge.retainRuns}`;
        // created_in_run_id 的 FK 是 ON DELETE SET NULL：删 run 时 PG 会去回填这些行，
        // 而作用域触发器此刻已查不到被删的 run，直接 RAISE「knowledge node scope mismatch」
        // 把整次发布回滚（现库实测 23 个 run 堆积即此因）。先在本事务内主动置空再删。
        await tx.$executeRaw`
          UPDATE knowledge_nodes n SET created_in_run_id = NULL
            FROM kh_kg_retired_runs retired
           WHERE n.created_in_run_id = retired.id`;
        await tx.$executeRaw`
          DELETE FROM knowledge_graph_runs r USING kh_kg_retired_runs retired
           WHERE r.id = retired.id`;
      }
      await tx.$executeRaw`
        DELETE FROM chunks c USING pages p
         WHERE p.id = c.page_id AND p.space_id = ${run.spaceId}::uuid
           AND c.index_version < p.index_version
           AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.chunk_id = c.id)`;
    });
    this.log.log(`知识图谱已发布 run=${runId} nodes=${stats.nodes} relations=${stats.relations} evidence=${stats.evidence}`);
  }

  async reconcile(): Promise<void> {
    if (!env.knowledge.enabled) return;
    let expired: { id: string; status: string }[] = [];
    await this.prisma.$transaction(async (tx) => {
      expired = await tx.$queryRaw<{ id: string; status: string }[]>`
        UPDATE knowledge_graph_runs
           SET status = CASE
                 WHEN COALESCE((stats->>'executionAttempts')::integer,
                   CASE WHEN started_at IS NOT NULL THEN 2 ELSE 0 END) >= 2
                 THEN 'failed' ELSE 'queued' END,
             finished_at = CASE
                 WHEN COALESCE((stats->>'executionAttempts')::integer,
                   CASE WHEN started_at IS NOT NULL THEN 2 ELSE 0 END) >= 2
                 THEN now() ELSE finished_at END,
             lease_token = NULL, lease_until = NULL, heartbeat_at = now(),
             error_message = CASE
                 WHEN COALESCE((stats->>'executionAttempts')::integer,
                   CASE WHEN started_at IS NOT NULL THEN 2 ELSE 0 END) >= 2
                 THEN 'worker lease expired and execution attempts exhausted'
                 ELSE 'worker lease expired' END
         WHERE status = 'running' AND lease_until < now()
        RETURNING id, status`;
      for (const run of expired) {
        if (run.status === "queued") {
          await tx.$executeRaw`UPDATE knowledge_run_pages SET status = 'pending', updated_at = now() WHERE run_id = ${run.id}::uuid AND status = 'extracting'`;
        }
      }
    });
    for (const run of expired.filter((row) => row.status === "failed")) {
      await this.deferRunPages(run.id);
    }
    const queued = await this.prisma.knowledgeGraphRun.findMany({
      where: { status: "queued", createdAt: { lt: new Date(Date.now() - 30_000) } },
      orderBy: { createdAt: "asc" }, take: 20,
    });
    for (const run of queued) {
      const maxAttempts = Math.max(1, env.knowledge.maxAttempts);
      const dispatched = await this.prisma.$queryRaw<{ attempt: number }[]>`
        UPDATE knowledge_graph_runs
           SET stats = jsonb_set(COALESCE(stats, '{}'::jsonb), '{dispatchAttempt}',
             to_jsonb(COALESCE((stats->>'dispatchAttempt')::integer, 0) + 1))
         WHERE id = ${run.id}::uuid AND status = 'queued'
           AND COALESCE((stats->>'dispatchAttempt')::integer, 0) < ${maxAttempts}
        RETURNING (stats->>'dispatchAttempt')::integer AS attempt`;
      const attempt = dispatched[0]?.attempt;
      if (attempt === undefined) {
        const exhausted = await this.prisma.$queryRaw<{ id: string }[]>`
          UPDATE knowledge_graph_runs
             SET status = 'failed', error_message = '知识图谱任务派发重试已耗尽', finished_at = now()
           WHERE id = ${run.id}::uuid AND status = 'queued'
             AND COALESCE((stats->>'dispatchAttempt')::integer, 0) >= ${maxAttempts}
          RETURNING id`;
        if (exhausted.length) await this.deferRunPages(run.id);
        continue;
      }
      await this.producer.enqueue({ runId: run.id, attempt });
    }
    const maxAttempts = Math.max(1, env.knowledge.maxAttempts);
    const spaces = await this.prisma.$queryRaw<{ space_id: string; reason: string }[]>`
      SELECT d.space_id, min(d.reason) AS reason
        FROM knowledge_dirty_pages d
       WHERE d.space_id > ${this.dirtySpaceCursor}::uuid
         AND d.attempts < ${maxAttempts}
         AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())
         -- 索引还没追上页面修订时先不派抽取：此前这类竞态会把整轮 run 打回失败，
         -- 连带把同空间其它页面的脏页 attempts 一起烧光（现库实测 15 条此类失败）。
         -- 超过 15 分钟仍未索引完则放行，退回原有失败/重试语义，避免饿死。
         AND NOT EXISTS (
           SELECT 1 FROM pages p
            WHERE p.id = d.page_id AND p.deleted_at IS NULL
              AND p.indexed_revision <> p.revision
              AND d.dirty_at > now() - interval '15 minutes'
         )
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_graph_runs r
            WHERE r.space_id = d.space_id AND r.status IN ('queued','running')
         )
       GROUP BY d.space_id
       ORDER BY d.space_id
       LIMIT 20`;
    this.dirtySpaceCursor = spaces.length === 20 ? spaces[19]!.space_id : "00000000-0000-0000-0000-000000000000";
    for (const row of spaces) {
      const runId = await this.requestBuild(row.space_id, { trigger: row.reason === "restored" ? "restore" : "index" })
        .catch((err) => {
          this.log.warn(`自动创建知识图谱任务失败 space=${row.space_id}: ${String(err)}`);
          return null;
        });
      if (!runId) continue;
      // 派发即计一次尝试（与话题层认领同口径）：收口失败的行原本每 30 秒白起一轮
      // 全空间抽取。成功抽取的页在发布时已经删行，这里只会伤到真正追不上的行，
      // 而页面真的再变化时索引路径会把 attempts 重置为 0。
      await this.prisma.$executeRaw`
        UPDATE knowledge_dirty_pages d
           SET attempts = LEAST(d.attempts + 1, ${maxAttempts}),
               next_attempt_at = now() + make_interval(secs => LEAST(30 * power(2, d.attempts)::integer, 21600))
         WHERE d.space_id = ${row.space_id}::uuid AND d.attempts < ${maxAttempts}
           AND EXISTS (SELECT 1 FROM knowledge_run_pages rp
                        WHERE rp.run_id = ${runId}::uuid AND rp.page_id = d.page_id)`;
    }
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
