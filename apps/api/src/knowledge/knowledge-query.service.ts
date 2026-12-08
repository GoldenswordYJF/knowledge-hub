import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuthUser } from "../common/auth-context";
import { resolveSpaceRole } from "../spaces/space-role";
import { AclService } from "../pages/acl.service";
import { PrismaService } from "../prisma/prisma.service";
import { KnowledgeService } from "./knowledge.service";
import { KnowledgeOntologyService, ontologyView, type OntologyRelationInput, type OntologyTypeInput } from "./knowledge-ontology.service";

@Injectable()
export class KnowledgeQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly knowledge: KnowledgeService,
    private readonly ontologyService: KnowledgeOntologyService,
  ) {}

  async status(user: AuthUser, spaceId: string) {
    await this.assertSpace(user, spaceId);
    const publication = await this.prisma.knowledgeGraphPublication.findUnique({ where: { spaceId }, include: { activeRun: true, activeOntology: true } });
    const running = await this.prisma.knowledgeGraphRun.findFirst({
      where: { spaceId, status: { in: ["queued", "running"] } },
      orderBy: { createdAt: "desc" },
    });
    return {
      spaceId,
      activeRunId: publication?.activeRunId ?? null,
      active: publication?.activeRun ? this.runView(publication.activeRun) : null,
      running: running ? this.runView(running) : null,
      dirtyPages: await this.prisma.knowledgeDirtyPage.count({ where: { spaceId } }),
      ontology: publication?.activeOntology
        ? ontologyView(publication.activeOntology)
        : await this.prisma.knowledgeOntology.findFirst({ where: { spaceId, status: "published" }, orderBy: { version: "desc" } }).then((row) => row ? ontologyView(row) : null),
      draftOntology: await this.prisma.knowledgeOntology.findFirst({ where: { spaceId, status: "draft" }, orderBy: { version: "desc" } }).then((row) => row ? ontologyView(row) : null),
    };
  }

  async listRuns(user: AuthUser, spaceId: string, cursor?: string, limit = 30) {
    await this.assertSpace(user, spaceId);
    const take = clamp(limit, 1, 100);
    const after = parseRunCursor(cursor);
    if (cursor && !after) throw new BadRequestException("无效的运行记录游标");
    const rows = await this.prisma.$queryRaw<RunListRow[]>`
      SELECT id, status, trigger, base_generation, model_name, stats, error_message,
             created_at, started_at, finished_at,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
        FROM knowledge_graph_runs
       WHERE space_id = ${spaceId}::uuid
         AND ${after
           ? Prisma.sql`(created_at, id) < (${after.timestamp}::timestamptz, ${after.id}::uuid)`
           : Prisma.sql`TRUE`}
       ORDER BY created_at DESC, id DESC LIMIT ${take + 1}`;
    const last = rows[take - 1];
    return {
      items: rows.slice(0, take).map((r) => this.runView({
        id: r.id, status: r.status, trigger: r.trigger, baseGeneration: r.base_generation,
        modelName: r.model_name, stats: r.stats, errorMessage: r.error_message,
        createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at,
      })),
      nextCursor: rows.length > take && last ? `${last.cursor_time}|${last.id}` : null,
    };
  }

  async graph(user: AuthUser, spaceId: string, opts?: { cursor?: string; limit?: number; types?: string[]; relationTypes?: string[] }) {
    await this.assertSpace(user, spaceId);
    return this.prisma.$transaction(async (tx) => {
    await this.assertSpaceSnapshot(tx, spaceId);
    const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId } });
    if (!publication?.activeRunId) return { runId: null, nodes: [], edges: [], totalNodes: 0, totalEdges: 0, nextCursor: null, edgesTruncated: false };
    const runId = publication.activeRunId;
    const scope = await this.cursorScope(tx, spaceId, runId);
    const visible = this.acl.visiblePagesSql(user, [spaceId]);
    if (!visible) throw new ForbiddenException("无空间访问权限");
    const typeFilter = opts?.types?.length ? Prisma.sql`AND n.type IN (${Prisma.join(opts.types)})` : Prisma.empty;
    const cursor = parseGraphCursor(opts?.cursor, scope);
    if (opts?.cursor && (!cursor || !sameCursorScope(cursor, scope))) throw new ConflictException("图谱游标已过期，请刷新后重试");
    const cursorFilter = cursor
      ? Prisma.sql`AND (nv.page_count < ${cursor.count} OR (nv.page_count = ${cursor.count} AND nv.id > ${cursor.id}::uuid))`      : Prisma.empty;
    const take = clamp(opts?.limit ?? 120, 1, 200) + 1;
    const rows = await tx.$queryRaw<GraphNodeRow[]>`
      WITH vis AS (${visible}),
      ev AS (
        SELECT e.id, e.node_id, e.page_id, e.chunk_id, e.quote, e.confidence, e.anchor, e.start_offset, e.end_offset
          FROM knowledge_evidence e JOIN vis v ON v.page_id = e.page_id
         WHERE e.run_id = ${runId}::uuid
      ),
      node_visible AS (
        SELECT n.id, n.type, n.name, n.normalized_name AS normalized_name, n.sense,
               count(DISTINCT e.page_id)::int AS page_count,
               max(e.confidence) AS confidence,
               (array_agg(e.quote ORDER BY e.page_id, e.id))[1] AS definition,
               nr.status AS review_status
          FROM knowledge_nodes n JOIN ev e ON e.node_id = n.id
          LEFT JOIN knowledge_node_reviews nr ON nr.node_id = n.id AND nr.run_id = ${runId}::uuid
         WHERE n.space_id = ${spaceId}::uuid AND coalesce(nr.status, 'pending') <> 'rejected' ${typeFilter}
         GROUP BY n.id, nr.status
      )
      SELECT * FROM node_visible nv WHERE TRUE ${cursorFilter}
       ORDER BY nv.page_count DESC, nv.id ASC LIMIT ${take}`;
    const nodes = rows.slice(0, take - 1);
    const totalNodes = Number((await tx.$queryRaw<{ count: bigint }[]>`
      WITH vis AS (${visible}), ev AS (
        SELECT e.node_id FROM knowledge_evidence e JOIN vis v ON v.page_id = e.page_id WHERE e.run_id = ${runId}::uuid
      )
      SELECT count(DISTINCT e.node_id) AS count FROM ev e JOIN knowledge_nodes n ON n.id = e.node_id
      LEFT JOIN knowledge_node_reviews nr ON nr.node_id = n.id AND nr.run_id = ${runId}::uuid
      WHERE n.space_id = ${spaceId}::uuid AND coalesce(nr.status, 'pending') <> 'rejected' ${typeFilter}`)[0]?.count ?? 0);
    const edgeFilter = opts?.relationTypes?.length ? Prisma.sql`AND r.type IN (${Prisma.join(opts.relationTypes)})` : Prisma.empty;
    const edgePage = await this.edgePage(tx, runId, scope, visible, nodes.map((n) => n.id), edgeFilter, 601);
    const totalEdges = await this.edgeCount(tx, spaceId, runId, visible, edgeFilter);
    return {
      runId,
      nodes: nodes.map((n) => ({
        id: n.id, type: n.type, name: n.name, normalizedName: n.normalized_name, sense: n.sense,
        pageCount: n.page_count, confidence: n.confidence, definition: n.definition,
        reviewStatus: n.review_status ?? "pending",
      })),
      edges: edgePage.slice(0, 600).map(edgeView),
      totalNodes,
      totalEdges,
      nextCursor: rows.length > take - 1 ? graphCursor(nodes[nodes.length - 1]!, scope) : null,
      edgesTruncated: edgePage.length > 600 || totalEdges > edgePage.length,
    };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async node(user: AuthUser, nodeId: string, cursor?: string, limit = 50, expectedRunId?: string) {
    return this.prisma.$transaction(async (tx) => {
    const { node, review, runId } = await this.visibleNode(tx, user, nodeId);
    this.assertExpectedRun(runId, expectedRunId);
    const visible = this.acl.visiblePagesSql(user, [node.spaceId]);
    if (!visible) throw new NotFoundException("知识点不存在");
    const scope = await this.cursorScope(tx, node.spaceId, runId);
    const after = parseEvidenceCursor(cursor, scope);
    if (cursor && (!after || !sameCursorScope(after, scope))) throw new ConflictException("证据游标已过期，请刷新后重试");
    const take = clamp(limit, 1, 200);
    const evidence = await tx.$queryRaw<EvidenceRow[]>`
      WITH vis AS (${visible})
      SELECT e.id, e.page_id, e.chunk_id, e.quote, e.confidence, e.anchor, e.start_offset, e.end_offset,
             p.title AS page_title, e.page_revision, e.index_version, c.ordinal AS chunk_ordinal
        FROM knowledge_evidence e
        JOIN vis v ON v.page_id = e.page_id
        JOIN pages p ON p.id = e.page_id
        LEFT JOIN chunks c ON c.id = e.chunk_id
       WHERE e.run_id = ${runId}::uuid AND e.node_id = ${nodeId}::uuid
         AND ${after ? Prisma.sql`e.id > ${after.id}::uuid` : Prisma.sql`TRUE`}
       ORDER BY e.id ASC LIMIT ${take + 1}`;
    const items = evidence.slice(0, take);
    return {
      runId,
      node: {
        id: node.id, type: node.type, name: node.name, normalizedName: node.normalizedName, sense: node.sense,
        reviewStatus: review?.status ?? "pending",
      },
      evidence: items.map(evidenceView),
      nextCursor: evidence.length > take ? evidenceCursor(items[items.length - 1]!, scope) : null,
    };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async nodeRelations(user: AuthUser, nodeId: string, cursor?: string, limit = 50, expectedRunId?: string) {
    return this.prisma.$transaction(async (tx) => {
    const { node, review, runId } = await this.visibleNode(tx, user, nodeId);
    this.assertExpectedRun(runId, expectedRunId);
    const visible = this.acl.visiblePagesSql(user, [node.spaceId]);
    if (!visible) return { runId, items: [], nextCursor: null };
    const take = clamp(limit, 1, 200);
    const scope = await this.cursorScope(tx, node.spaceId, runId);
    const after = parseEdgeCursor(cursor, scope);
    if (cursor && (!after || !sameCursorScope(after, scope))) throw new ConflictException("关系游标已过期，请刷新后重试");
    const rows = await this.edgeQuery(tx, runId, scope, visible, Prisma.sql`AND (r.src_node_id = ${nodeId}::uuid OR r.dst_node_id = ${nodeId}::uuid)`, cursor, take + 1);
    const items = rows.slice(0, take);
    const last = items[items.length - 1];
    return { runId, items: items.map(edgeView), nextCursor: rows.length > take && last ? edgeCursor(last, scope) : null };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async relations(user: AuthUser, spaceId: string, opts?: { cursor?: string; limit?: number; relationTypes?: string[]; expectedRunId?: string }) {
    await this.assertSpace(user, spaceId);
    return this.prisma.$transaction(async (tx) => {
    await this.assertSpaceSnapshot(tx, spaceId);
    const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId } });
    if (!publication?.activeRunId) return { runId: null, items: [], nextCursor: null };
    const runId = publication.activeRunId;
    const scope = await this.cursorScope(tx, spaceId, runId);
    this.assertExpectedRun(runId, opts?.expectedRunId);
    const visible = this.acl.visiblePagesSql(user, [spaceId]);
    if (!visible) throw new ForbiddenException("无空间访问权限");
    const after = parseEdgeCursor(opts?.cursor, scope);
    if (opts?.cursor && (!after || !sameCursorScope(after, scope))) throw new ConflictException("关系游标已过期，请刷新后重试");
    const edgeFilter = opts?.relationTypes?.length ? Prisma.sql`AND r.type IN (${Prisma.join(opts.relationTypes)})` : Prisma.empty;
    const take = clamp(opts?.limit ?? 200, 1, 500);
    const rows = await this.edgeQuery(tx, runId, scope, visible, edgeFilter, opts?.cursor, take + 1);
    const items = rows.slice(0, take);
    const last = items[items.length - 1];
    return { runId, items: items.map(edgeView), nextCursor: rows.length > take && last ? edgeCursor(last, scope) : null };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private assertExpectedRun(runId: string, expectedRunId?: string) {
    if (expectedRunId && expectedRunId !== runId) throw new ConflictException("发布版本已变化，请刷新图谱");
  }

  private async visibleNode(tx: Prisma.TransactionClient, user: AuthUser, nodeId: string) {
    const node = await tx.knowledgeNode.findUnique({ where: { id: nodeId } });
    if (!node) throw new NotFoundException("知识点不存在");
    await this.assertSpaceSnapshot(tx, node.spaceId);
    const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId: node.spaceId } });
    if (!publication?.activeRunId) throw new NotFoundException("知识点不存在");
    const review = await tx.knowledgeNodeReview.findUnique({ where: { nodeId_runId: { nodeId, runId: publication.activeRunId } } });
    if (review?.status === "rejected") throw new NotFoundException("知识点不存在");
    const visible = this.acl.visiblePagesSql(user, [node.spaceId]);
    if (!visible) throw new NotFoundException("知识点不存在");
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH vis AS (${visible})
      SELECT e.id FROM knowledge_evidence e JOIN vis v ON v.page_id = e.page_id
       WHERE e.run_id = ${publication.activeRunId}::uuid AND e.node_id = ${nodeId}::uuid LIMIT 1`;
    if (!rows.length) throw new NotFoundException("知识点不存在");
    return { node, review, runId: publication.activeRunId };
  }

  async build(user: AuthUser, spaceId: string, full: boolean) {
    const role = user.isSystemAdmin ? "admin" : await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
    const runId = await this.knowledge.requestBuild(spaceId, { full, resetRetry: true });
    return { runId };
  }

  async ontology(user: AuthUser, spaceId: string) {
    await this.assertSpace(user, spaceId);
    const publication = await this.prisma.knowledgeGraphPublication.findUnique({ where: { spaceId }, include: { activeOntology: true } });
    const draft = await this.prisma.knowledgeOntology.findFirst({ where: { spaceId, status: "draft" }, orderBy: { version: "desc" } });
    return {
      ontology: publication?.activeOntology
        ? ontologyView(publication.activeOntology)
        : await this.prisma.knowledgeOntology.findFirst({ where: { spaceId, status: "published" }, orderBy: { version: "desc" } }).then((row) => row ? ontologyView(row) : null),
      draftOntology: draft ? ontologyView(draft) : null,
    };
  }

  async saveOntology(user: AuthUser, spaceId: string, input: { types: OntologyTypeInput[]; relationTypes: OntologyRelationInput[] }, expectedVersion?: number) {
    await this.assertEditor(user, spaceId);
    return this.ontologyService.saveDraft(spaceId, input, expectedVersion);
  }

  async generateOntology(user: AuthUser, spaceId: string, expectedVersion?: number) {
    await this.assertEditor(user, spaceId);
    return this.ontologyService.generate(user, spaceId, expectedVersion);
  }

  async publishOntology(user: AuthUser, spaceId: string, expectedVersion?: number) {
    await this.assertEditor(user, spaceId);
    return this.ontologyService.publishDraft(spaceId, expectedVersion);
  }

  async rollback(user: AuthUser, spaceId: string, runId: string, expectedRunId?: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM spaces WHERE id = ${spaceId}::uuid FOR UPDATE`;
        await this.assertEditorSnapshot(tx, user, spaceId);
        await tx.$executeRaw`SELECT space_id FROM knowledge_graph_publications WHERE space_id = ${spaceId}::uuid FOR UPDATE`;
        const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId } });
        this.assertExpectedRun(publication?.activeRunId ?? "", expectedRunId);
        const running = await tx.knowledgeGraphRun.count({ where: { spaceId, status: { in: ["queued", "running"] } } });
        if (running) throw new ConflictException("空间有进行中的知识图谱任务，不能回滚");
        const target = await tx.knowledgeGraphRun.findFirst({ where: { id: runId, spaceId, status: { in: ["published", "superseded"] } } });
        if (!target) throw new NotFoundException("目标版本不存在或不是已发布版本");
        const blocked = await tx.knowledgeRunPage.count({ where: { runId, status: { in: ["pending", "extracting", "failed"] } } });
        if (blocked) throw new ConflictException("目标版本存在未完成或失败页面，不能回滚");
        await tx.knowledgeOntology.updateMany({ where: { spaceId, status: "published" }, data: { status: "archived" } });
        await tx.knowledgeOntology.update({ where: { id: target.ontologyId }, data: { status: "published", publishedAt: new Date() } });
        await tx.knowledgeGraphRun.updateMany({ where: { spaceId, status: "published" }, data: { status: "superseded" } });
        await tx.knowledgeGraphRun.update({ where: { id: runId }, data: { status: "published" } });
        await tx.knowledgeGraphPublication.update({ where: { spaceId }, data: { activeRunId: runId, activeOntologyId: target.ontologyId } });
        await tx.$executeRaw`UPDATE spaces SET graph_generation = graph_generation + 1 WHERE id = ${spaceId}::uuid`;
        return { ok: true, runId };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      this.rethrowReviewConflict(error);
    }
  }

  async reviewNode(user: AuthUser, nodeId: string, status: "pending" | "confirmed" | "rejected", note?: string, expectedRunId?: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const node = await tx.knowledgeNode.findUnique({ where: { id: nodeId } });
        if (!node) throw new NotFoundException("知识点不存在");
        await tx.$executeRaw`SELECT id FROM spaces WHERE id = ${node.spaceId}::uuid FOR UPDATE`;
        await this.assertEditorSnapshot(tx, user, node.spaceId);
        await tx.$executeRaw`SELECT space_id FROM knowledge_graph_publications WHERE space_id = ${node.spaceId}::uuid FOR UPDATE`;
        const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId: node.spaceId } });
        if (!publication?.activeRunId) throw new NotFoundException("知识点不存在");
        const runId = publication.activeRunId;
        this.assertExpectedRun(runId, expectedRunId);
        const evidence = await tx.$queryRaw<{ page_id: string }[]>`
          SELECT DISTINCT page_id FROM knowledge_evidence
           WHERE run_id = ${runId}::uuid AND node_id = ${nodeId}::uuid`;
        await this.assertEvidenceEditorSnapshot(tx, user, node.spaceId, evidence.map((row) => row.page_id));
        await tx.knowledgeNodeReview.upsert({
          where: { nodeId_runId: { nodeId, runId } },
          create: { nodeId, runId, status, reviewedBy: user.id, reviewedAt: new Date(), note: note?.slice(0, 1000) ?? null },
          update: { status, reviewedBy: user.id, reviewedAt: new Date(), note: note?.slice(0, 1000) ?? null },
        });
        await tx.$executeRaw`UPDATE spaces SET curation_version = curation_version + 1 WHERE id = ${node.spaceId}::uuid`;
        return { ok: true };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      this.rethrowReviewConflict(error);
    }
  }

  async reviewRelation(user: AuthUser, relationKey: string, status: "pending" | "confirmed" | "rejected", note?: string, expectedRunId?: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const relation = await tx.knowledgeRelation.findFirst({ where: { relationKey }, orderBy: { createdAt: "desc" } });
        if (!relation) throw new NotFoundException("知识关系不存在");
        await tx.$executeRaw`SELECT id FROM spaces WHERE id = ${relation.spaceId}::uuid FOR UPDATE`;
        await this.assertEditorSnapshot(tx, user, relation.spaceId);
        await tx.$executeRaw`SELECT space_id FROM knowledge_graph_publications WHERE space_id = ${relation.spaceId}::uuid FOR UPDATE`;
        const publication = await tx.knowledgeGraphPublication.findUnique({ where: { spaceId: relation.spaceId } });
        if (!publication?.activeRunId) throw new NotFoundException("知识关系不存在");
        const runId = publication.activeRunId;
        this.assertExpectedRun(runId, expectedRunId);
        const active = await tx.knowledgeRelation.findFirst({ where: { runId, relationKey } });
        if (!active) throw new NotFoundException("知识关系不存在");
        const evidence = await tx.$queryRaw<{ page_id: string }[]>`
          SELECT DISTINCT page_id FROM (
            SELECT se.page_id FROM knowledge_relation_evidence re
            JOIN knowledge_evidence se ON se.id = re.src_evidence_id
            WHERE re.relation_id = ${active.id}::uuid
            UNION
            SELECT de.page_id FROM knowledge_relation_evidence re
            JOIN knowledge_evidence de ON de.id = re.dst_evidence_id
            WHERE re.relation_id = ${active.id}::uuid
          ) evidence_pages`;
        await this.assertEvidenceEditorSnapshot(tx, user, relation.spaceId, evidence.map((row) => row.page_id));
        await tx.knowledgeRelationReview.upsert({
          where: { relationKey_runId: { relationKey, runId } },
          create: { relationKey, runId, status, reviewedBy: user.id, reviewedAt: new Date(), note: note?.slice(0, 1000) ?? null },
          update: { status, reviewedBy: user.id, reviewedAt: new Date(), note: note?.slice(0, 1000) ?? null },
        });
        await tx.$executeRaw`UPDATE spaces SET curation_version = curation_version + 1 WHERE id = ${relation.spaceId}::uuid`;
        return { ok: true };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      this.rethrowReviewConflict(error);
    }
  }

  private async assertSpace(user: AuthUser, spaceId: string): Promise<void> {
    if (!(await this.acl.visibleSpaceIds(user, [spaceId])).includes(spaceId)) throw new NotFoundException("空间不存在");
  }

  private async assertSpaceSnapshot(tx: Prisma.TransactionClient, spaceId: string): Promise<void> {
    const space = await tx.space.findUnique({ where: { id: spaceId }, select: { archivedAt: true } });
    if (!space || space.archivedAt) throw new NotFoundException("空间不存在");
  }

  private async assertEditor(user: AuthUser, spaceId: string): Promise<void> {
    const role = user.isSystemAdmin ? "admin" : await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");
  }

  private async assertEditorSnapshot(tx: Prisma.TransactionClient, user: AuthUser, spaceId: string): Promise<void> {
    const rows = await tx.$queryRaw<{ archived_at: Date | null; role: string | null }[]>`
      SELECT s.archived_at, m.role FROM spaces s
       LEFT JOIN space_members m ON m.space_id = s.id AND m.user_id = ${user.id}::uuid
       WHERE s.id = ${spaceId}::uuid`;
    const row = rows[0];
    if (!row || row.archived_at || (!user.isSystemAdmin && !["admin", "editor"].includes(row.role ?? ""))) {
      throw new ForbiddenException("需要空间编辑权限");
    }
  }

  private async assertEvidenceEditorSnapshot(tx: Prisma.TransactionClient, user: AuthUser, spaceId: string, pageIds: string[]): Promise<void> {
    const editable = this.acl.editablePagesSql(user, [spaceId]);
    if (!editable || !pageIds.length) throw new ForbiddenException("需要至少一条可见且可编辑的证据页");
    const rows = await tx.$queryRaw<{ page_id: string }[]>`
      WITH ed AS (${editable}) SELECT page_id FROM ed WHERE page_id IN (${Prisma.join(pageIds.map((id) => Prisma.sql`${id}::uuid`))}) LIMIT 1`;
    if (!rows.length) throw new ForbiddenException("需要至少一条可见且可编辑的证据页");
  }

  private rethrowReviewConflict(error: unknown): never {
    const failure = error as { code?: string; meta?: { code?: string } };
    if (["P2034", "40001", "40P01"].includes(failure?.code ?? "")
      || ["40001", "40P01"].includes(failure?.meta?.code ?? "")) {
      throw new ConflictException("权限或发布版本已变化，请重试");
    }
    throw error;
  }

  private runView(run: { id: string; status: string; trigger: string; baseGeneration: bigint; modelName: string | null; stats: unknown; errorMessage: string | null; createdAt: Date; startedAt: Date | null; finishedAt: Date | null }) {
    return {
      id: run.id, status: run.status, trigger: run.trigger, generation: Number(run.baseGeneration),
      model: run.modelName, stats: run.stats, error: run.errorMessage,
      createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    };
  }

  private async cursorScope(tx: Prisma.TransactionClient, spaceId: string, runId: string): Promise<CursorScope> {
    const space = await tx.space.findUniqueOrThrow({ where: { id: spaceId }, select: { aclVersion: true, graphGeneration: true, curationVersion: true } });
    return { runId, aclVersion: space.aclVersion.toString(), graphGeneration: space.graphGeneration.toString(), curationVersion: space.curationVersion.toString() };
  }

  private edgeQuery(tx: Prisma.TransactionClient, runId: string, scope: CursorScope, visible: Prisma.Sql, extra: Prisma.Sql, cursor: string | undefined, take: number): Promise<EdgeRow[]> {
    const after = parseEdgeCursor(cursor, scope);
    if (cursor && !after) return Promise.reject(new BadRequestException("无效的关系游标"));
    return tx.$queryRaw<EdgeRow[]>`
      WITH vis AS (${visible}), ev AS (
        SELECT e.id, e.node_id, e.page_id, e.chunk_id, e.page_revision, e.index_version, e.anchor
          FROM knowledge_evidence e JOIN vis v ON v.page_id = e.page_id
         WHERE e.run_id = ${runId}::uuid
      ), candidates AS (
        SELECT DISTINCT ON (r.relation_key)
               rtrim(r.relation_key) AS relation_key, r.src_node_id, r.dst_node_id, r.type, r.confidence, r.confidence::text AS confidence_text, r.value, r.unit, r.condition,
               s.name AS src_name, s.type AS src_type, d.name AS dst_name, d.type AS dst_type,
               p.title AS page_title, p.id AS page_id, se.chunk_id, c.ordinal AS chunk_ordinal,
               se.page_revision, se.index_version, re.start_offset, re.end_offset,
               re.quote, se.anchor, ot.directed, rr.status AS review_status
          FROM knowledge_relations r
          JOIN knowledge_graph_publications pub ON pub.space_id = r.space_id
          JOIN knowledge_ontologies o ON o.id = pub.active_ontology_id
          LEFT JOIN LATERAL (
            SELECT (value->>'directed')::boolean AS directed
              FROM jsonb_array_elements(o.relation_types) value
             WHERE value->>'key' = r.type LIMIT 1
          ) ot ON true
          JOIN knowledge_relation_evidence re ON re.relation_id = r.id
          JOIN ev se ON se.id = re.src_evidence_id
          JOIN ev de ON de.id = re.dst_evidence_id
          JOIN knowledge_nodes s ON s.id = r.src_node_id
          JOIN knowledge_nodes d ON d.id = r.dst_node_id
          LEFT JOIN knowledge_node_reviews sr ON sr.node_id = s.id AND sr.run_id = ${runId}::uuid
          LEFT JOIN knowledge_node_reviews dr ON dr.node_id = d.id AND dr.run_id = ${runId}::uuid
          JOIN pages p ON p.id = se.page_id AND p.id = de.page_id
          LEFT JOIN chunks c ON c.id = se.chunk_id
          LEFT JOIN knowledge_relation_reviews rr ON rr.relation_key = r.relation_key AND rr.run_id = ${runId}::uuid
         WHERE r.run_id = ${runId}::uuid AND coalesce(rr.status, 'pending') <> 'rejected'
           AND coalesce(sr.status, 'pending') <> 'rejected' AND coalesce(dr.status, 'pending') <> 'rejected' ${extra}
         ORDER BY r.relation_key, r.confidence DESC, se.id ASC
      )
      SELECT * FROM candidates c
       WHERE ${after ? Prisma.sql`(c.confidence < ${after.confidence}::double precision OR (c.confidence = ${after.confidence}::double precision AND c.relation_key > ${after.key}::char(64)))` : Prisma.sql`TRUE`}
       ORDER BY c.confidence DESC, c.relation_key ASC LIMIT ${take}`;
  }

  private async edgePage(tx: Prisma.TransactionClient, runId: string, scope: CursorScope, visible: Prisma.Sql, nodeIds: string[], filter: Prisma.Sql, take: number): Promise<EdgeRow[]> {
    if (!nodeIds.length) return [];
    return this.edgeQuery(tx, runId, scope, visible, Prisma.sql`${filter} AND (r.src_node_id = ANY(${nodeIds}::uuid[]) AND r.dst_node_id = ANY(${nodeIds}::uuid[]))`, undefined, take);
  }

  private async edgeCount(tx: Prisma.TransactionClient, spaceId: string, runId: string, visible: Prisma.Sql, filter: Prisma.Sql): Promise<number> {
    const rows = await tx.$queryRaw<{ count: bigint }[]>`
      WITH vis AS (${visible}), ev AS (
        SELECT e.id, e.page_id FROM knowledge_evidence e JOIN vis v ON v.page_id = e.page_id WHERE e.run_id = ${runId}::uuid
      )
      SELECT count(DISTINCT r.relation_key) AS count
        FROM knowledge_relations r
        JOIN knowledge_relation_evidence re ON re.relation_id = r.id
        JOIN ev se ON se.id = re.src_evidence_id JOIN ev de ON de.id = re.dst_evidence_id AND de.page_id = se.page_id
        JOIN knowledge_nodes s ON s.id = r.src_node_id
        JOIN knowledge_nodes d ON d.id = r.dst_node_id
        LEFT JOIN knowledge_node_reviews sr ON sr.node_id = s.id AND sr.run_id = ${runId}::uuid
        LEFT JOIN knowledge_node_reviews dr ON dr.node_id = d.id AND dr.run_id = ${runId}::uuid
        LEFT JOIN knowledge_relation_reviews rr ON rr.relation_key = r.relation_key AND rr.run_id = ${runId}::uuid
       WHERE r.run_id = ${runId}::uuid AND r.space_id = ${spaceId}::uuid
         AND coalesce(rr.status, 'pending') <> 'rejected'
         AND coalesce(sr.status, 'pending') <> 'rejected' AND coalesce(dr.status, 'pending') <> 'rejected' ${filter}`;
    return Number(rows[0]?.count ?? 0);
  }
}

interface RunListRow {
  id: string; status: string; trigger: string; base_generation: bigint;
  model_name: string | null; stats: unknown; error_message: string | null;
  created_at: Date; started_at: Date | null; finished_at: Date | null; cursor_time: string;
}
interface GraphNodeRow {
  id: string; type: string; name: string; normalized_name: string; sense: string;
  page_count: number; confidence: number; definition: string; review_status: string | null;
}
interface EdgeRow {
  relation_key: string; src_node_id: string; dst_node_id: string; type: string; confidence: number; confidence_text: string;
  value: string | null; unit: string | null; condition: string | null;
  src_name: string; src_type: string; dst_name: string; dst_type: string;
  page_title: string; page_id: string; chunk_id: string | null; chunk_ordinal: number | null;
  page_revision: number; index_version: number; start_offset: number; end_offset: number;
  quote: string; anchor: unknown; directed: boolean | null; review_status: string | null;
}
interface EvidenceRow {
  id: string; page_id: string; chunk_id: string | null; quote: string; confidence: number;
  anchor: unknown; start_offset: number; end_offset: number; page_title: string; chunk_ordinal: number | null;
  page_revision: number; index_version: number;
}
function evidenceView(e: EvidenceRow) {
  return { id: e.id, pageId: e.page_id, pageTitle: e.page_title, chunkId: e.chunk_id, chunkOrdinal: e.chunk_ordinal,
    quote: e.quote, confidence: e.confidence, anchor: e.anchor, startOffset: e.start_offset, endOffset: e.end_offset,
    pageRevision: e.page_revision, indexVersion: e.index_version };
}
function edgeView(e: EdgeRow) {
  return { key: e.relation_key.trim(), src: { id: e.src_node_id, name: e.src_name, type: e.src_type },
    dst: { id: e.dst_node_id, name: e.dst_name, type: e.dst_type }, type: e.type, confidence: e.confidence,
    value: e.value, unit: e.unit, condition: e.condition, directed: e.directed ?? true,
    evidence: { pageId: e.page_id, pageTitle: e.page_title, chunkId: e.chunk_id, chunkOrdinal: e.chunk_ordinal,
      pageRevision: e.page_revision, indexVersion: e.index_version, startOffset: e.start_offset, endOffset: e.end_offset,
      quote: e.quote, anchor: e.anchor },
    reviewStatus: e.review_status ?? "pending" };
}
function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : min;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RELATION_KEY = /^[0-9a-f]{64}$/;

interface CursorScope {
  runId: string;
  aclVersion: string;
  graphGeneration: string;
  curationVersion: string;
}
function sameCursorScope(value: CursorScope, scope: CursorScope): boolean {
  return value.runId === scope.runId && value.aclVersion === scope.aclVersion
    && value.graphGeneration === scope.graphGeneration && value.curationVersion === scope.curationVersion;
}
function graphCursor(node: GraphNodeRow, scope: CursorScope): string {
  return Buffer.from(JSON.stringify({ ...scope, count: node.page_count, id: node.id })).toString("base64url");
}
function parseGraphCursor(cursor: string | undefined, scope: CursorScope): (CursorScope & { count: number; id: string }) | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    return validScope(value) && typeof value.id === "string" && UUID.test(value.id) && typeof value.count === "number" && Number.isInteger(value.count) && value.count >= 0
      ? { runId: value.runId, aclVersion: value.aclVersion, graphGeneration: value.graphGeneration, curationVersion: value.curationVersion, id: value.id, count: value.count }
      : null;
  } catch { return null; }
}
function parseRunCursor(cursor?: string): { timestamp: string; id: string } | null {
  if (!cursor) return null;
  const [timestamp, id, extra] = cursor.split("|");
  const canonicalTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(timestamp ?? "");
  return !extra && canonicalTimestamp && id && UUID.test(id) && Number.isFinite(new Date(timestamp!).getTime())
    ? { timestamp: timestamp!, id }
    : null;
}
function edgeCursor(edge: EdgeRow, scope: CursorScope): string {
  return Buffer.from(JSON.stringify({ ...scope, confidence: edge.confidence_text, key: edge.relation_key })).toString("base64url");
}
function parseEdgeCursor(cursor: string | undefined, scope: CursorScope): (CursorScope & { confidence: string; key: string }) | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    return validScope(value) && typeof value.key === "string" && RELATION_KEY.test(value.key) && typeof value.confidence === "string" && value.confidence.trim() !== "" && Number.isFinite(Number(value.confidence))
      ? { runId: value.runId, aclVersion: value.aclVersion, graphGeneration: value.graphGeneration, curationVersion: value.curationVersion, key: value.key, confidence: value.confidence }
      : null;
  } catch { return null; }
}
function validScope(value: Record<string, unknown>): value is Record<string, unknown> & CursorScope {
  return typeof value.runId === "string" && UUID.test(value.runId)
    && typeof value.aclVersion === "string" && /^\d+$/.test(value.aclVersion)
    && typeof value.graphGeneration === "string" && /^\d+$/.test(value.graphGeneration)
    && typeof value.curationVersion === "string" && /^\d+$/.test(value.curationVersion);
}
function evidenceCursor(evidence: EvidenceRow, scope: CursorScope): string {
  return Buffer.from(JSON.stringify({ ...scope, id: evidence.id })).toString("base64url");
}
function parseEvidenceCursor(cursor: string | undefined, scope: CursorScope): (CursorScope & { id: string }) | null {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    return validScope(value) && typeof value.id === "string" && UUID.test(value.id)
      ? { runId: value.runId, aclVersion: value.aclVersion, graphGeneration: value.graphGeneration, curationVersion: value.curationVersion, id: value.id }
      : null;
  } catch { return null; }
}
