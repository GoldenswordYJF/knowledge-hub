import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

process.env.DATABASE_URL ??= "postgresql://kh:change_me_pg@localhost:5432/kh";
process.env.KH_KNOWLEDGE_MAX_ATTEMPTS ??= "2";
process.env.KH_KNOWLEDGE_RETAIN_RUNS ??= "20";

const { PrismaService } = await import("../apps/api/src/prisma/prisma.service");
const { KnowledgeService } = await import("../apps/api/src/knowledge/knowledge.service");
const { KnowledgeQueryService } = await import("../apps/api/src/knowledge/knowledge-query.service");
const { IndexingService } = await import("../apps/api/src/indexing/indexing.service");
const { PagesService } = await import("../apps/api/src/pages/pages.service");
const { AclService } = await import("../apps/api/src/pages/acl.service");
const { supportsRelationQuote } = await import("../apps/api/src/knowledge/knowledge-extractor");
const { createReconcileSweeper } = await import("../apps/api/src/worker-reconcile");
const { SpacesService } = await import("../apps/api/src/spaces/spaces.service");
const { env } = await import("../apps/api/src/config/env");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
  if (ok) passed++;
  else failed++;
}

const prisma = new PrismaService();
const jobs: Array<{ runId: string; attempt: number }> = [];
const producer = { enqueue: async (job: { runId: string; attempt: number }) => { jobs.push(job); } };
let rejectResolve = false;
const gateway = {
  resolve: async (_scope: string, _id: string, purpose: string) => {
    if (rejectResolve) throw new Error("probe model route unavailable");
    return {
      providerId: randomUUID(), providerName: "probe", kind: purpose === "embedding" ? "embedding" : "chat",
      baseUrl: base, apiBaseUrl: base, model: "probe", params: {}, cloud: false,
    };
  },
};
const knowledge = new KnowledgeService(prisma as never, gateway as never, producer as never);
const acl = new AclService(prisma as never);
const query = new KnowledgeQueryService(prisma as never, acl as never, knowledge as never);
const indexing = new IndexingService(prisma as never, gateway as never, { notify: async () => undefined } as never);
const pagesService = new PagesService(prisma as never, new AclService(prisma as never) as never, indexing as never, { enqueuePage: async () => undefined } as never);
const spacesService = new SpacesService(prisma as never, new AclService(prisma as never) as never);
const userId = "10000000-0000-0000-0000-000000000001";
const actor = { id: userId, email: "probe@kg.local", name: "probe", isSystemAdmin: true, kind: "member" } as never;

const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw) as { input?: string[]; messages?: Array<{ content: string }> };
    if (req.url?.endsWith("/embeddings")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: (body.input ?? []).map((_, index) => ({ index, embedding: [1, ...Array(1023).fill(0)] })) }));
      return;
    }
    const prompt = body.messages?.at(-1)?.content ?? "";
    const payload = JSON.parse(prompt) as { pageTitle?: string; chunks?: Array<{ chunkId: string; text: string }> };
    const chunk = payload.chunks?.[0];
    const evidence = [{ chunkId: chunk?.chunkId, quote: chunk?.text }];
    const node = (key: string, name: string, type = "entity", sense = "型号") => ({ key, name, type, sense, description: `${name} 说明`, aliases: [], confidence: 0.95, evidence });
    let content: string;
    if (payload.pageTitle?.includes("FAIL")) content = "not-json";
    else if (payload.pageTitle?.includes("RELATION-STAGE")) content = JSON.stringify({ nodes: [node("n1", "Zynq-7000")] });
    else if (payload.nodes) content = payload.pageTitle?.includes("RELATION")
      ? JSON.stringify({ relations: [{ srcKey: "n1", dstKey: "n2", type: "uses", value: null, unit: null, condition: null, confidence: 0.9, evidence: evidence[0] }] })
      : JSON.stringify({ relations: [] });
    else content = payload.pageTitle?.includes("RELATION")
      ? JSON.stringify({ nodes: [node("n1", "Zynq-7000"), node("n2", "AXI", "concept", "接口")] })
      : JSON.stringify({ nodes: [node("n1", "Zynq-7000")] });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  } catch (error) {
    res.statusCode = 500;
    res.end(String(error));
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const base = `http://127.0.0.1:${address.port}/v1`;

const probeSpaceIds = new Set<string>();
const probeUserIds = new Set<string>();
const finalProbeSpaces: string[] = [];
async function seedSpace(label: string, pageTitles: string[]) {
  const spaceId = randomUUID();
  probeSpaceIds.add(spaceId);
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${userId}::uuid,'probe@kg.local','probe','x') ON CONFLICT (id) DO NOTHING`;
  await prisma.$executeRaw`INSERT INTO spaces (id,name,slug,owner_id) VALUES (${spaceId}::uuid,${label},${`${label}-${spaceId.slice(0, 8)}`},${userId}::uuid)`;
  const pageIds: string[] = [];
  for (const title of pageTitles) {
    const pageId = randomUUID();
    const chunkId = randomUUID();
    const text = "Zynq-7000 是一种 SoC。它包含 ARM Cortex-A9 双核处理器和 FPGA 可编程逻辑。Zynq-7000 使用 AXI 总线。";
    await prisma.$executeRaw`
      INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by,indexed_revision,indexed_content_hash)
      VALUES (${pageId}::uuid,${spaceId}::uuid,'note',${title},${JSON.stringify({ schema: "markdown-v1", markdown: text })}::jsonb,
              ${userId}::uuid,${userId}::uuid,1,encode(sha256(convert_to(${JSON.stringify({ schema: "markdown-v1", markdown: text })}::text,'UTF8')),'hex'))`;
    await prisma.$executeRaw`
      INSERT INTO chunks (id,page_id,ordinal,index_version,title,text,token_count,anchor)
      VALUES (${chunkId}::uuid,${pageId}::uuid,0,1,${title},${text},30,'{}'::jsonb)`;
    await prisma.$executeRaw`
      INSERT INTO knowledge_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason)
      SELECT id,space_id,revision,index_version,encode(sha256(convert_to(content::text,'UTF8')),'hex'),'edited' FROM pages WHERE id=${pageId}::uuid`;
    pageIds.push(pageId);
  }
  return { spaceId, pageIds };
}

try {
  await prisma.$connect();
  const retry = await seedSpace("KG reliability retry", ["RETRY"]);
  rejectResolve = true;
  const firstRun = await knowledge.requestBuild(retry.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await assert.rejects(() => knowledge.process({ runId: firstRun, attempt: 0 }));
  const firstDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: retry.pageIds[0]! } });
  check("KG-REL-01 运行级失败登记指数退避", firstDirty.attempts === 1 && !!firstDirty.nextAttemptAt && firstDirty.nextAttemptAt > new Date(), JSON.stringify(firstDirty));
  rejectResolve = false;
  await knowledge.process({ runId: firstRun, attempt: 1 });
  const afterBullRetry = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: firstRun } });
  const afterBullDirty = await prisma.knowledgeDirtyPage.findUnique({ where: { pageId: retry.pageIds[0]! } });
  const afterBullEvidence = await prisma.knowledgeEvidence.count({ where: { runId: firstRun } });
  check("KG-REL-02 BullMQ 第二次尝试恢复后真实发布", afterBullRetry.status === "published" && afterBullDirty === null && afterBullEvidence > 0 && (afterBullRetry.stats as { executionAttempts?: number }).executionAttempts === 2, JSON.stringify({ status: afterBullRetry.status, dirty: afterBullDirty, evidence: afterBullEvidence, stats: afterBullRetry.stats }));

  await prisma.$executeRaw`
    INSERT INTO knowledge_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason,attempts,next_attempt_at)
    SELECT id,space_id,revision,index_version,encode(sha256(convert_to(content::text,'UTF8')),'hex'),'edited',0,now()
      FROM pages WHERE id=${retry.pageIds[0]}::uuid
    ON CONFLICT (page_id) DO UPDATE SET attempts=0,next_attempt_at=now(),reason='edited'`;
  const secondRun = await knowledge.requestBuild(retry.spaceId, { trigger: "index" });
  const secondRows = await prisma.knowledgeRunPage.count({ where: { runId: secondRun } });
  rejectResolve = true;
  await assert.rejects(() => knowledge.process({ runId: secondRun, attempt: 0 }));
  const retryMarkersBefore = await prisma.knowledgeRunPage.findMany({ where: { runId: secondRun }, select: { status: true, retryDeferredAt: true } });
  await assert.rejects(() => knowledge.process({ runId: secondRun, attempt: 1 }));
  const exhausted = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: retry.pageIds[0]! } });
  const retryMarkersAfter = await prisma.knowledgeRunPage.findMany({ where: { runId: secondRun }, select: { status: true, retryDeferredAt: true } });
  await knowledge.process({ runId: secondRun, attempt: 2 });
  const afterThirdAttempt = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: secondRun } });
  check("KG-REL-03 同一 run 跨 job 仅执行两次且耗尽后停止", secondRows === 1 && exhausted.attempts === 2 && exhausted.nextAttemptAt === null && retryMarkersAfter.every((row) => row.retryDeferredAt !== null) && afterThirdAttempt.status === "failed" && (afterThirdAttempt.stats as { executionAttempts?: number }).executionAttempts === 2, JSON.stringify({ exhausted, before: retryMarkersBefore, after: retryMarkersAfter, stats: afterThirdAttempt.stats }));
  rejectResolve = false;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET next_attempt_at=now() WHERE page_id=${retry.pageIds[0]}::uuid`;
  const retryRunIds = (await prisma.knowledgeGraphRun.findMany({ where: { spaceId: retry.spaceId }, select: { id: true } })).map((run) => run.id);
  const jobsBeforeReconcile = jobs.filter((job) => retryRunIds.includes(job.runId)).length;
  const runsBeforeReconcile = retryRunIds.length;
  await knowledge.reconcile();
  check("KG-REL-04 耗尽后 reconcile 不创建第六次任务", jobs.filter((job) => retryRunIds.includes(job.runId)).length === jobsBeforeReconcile && await prisma.knowledgeGraphRun.count({ where: { spaceId: retry.spaceId } }) === runsBeforeReconcile);

  const race = await seedSpace("KG reliability reconcile race", ["RACE"]);
  const retryReconcileRun = await knowledge.requestBuild(race.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await prisma.$executeRaw`UPDATE knowledge_graph_runs SET created_at=now()-interval '1 minute' WHERE id=${retryReconcileRun}::uuid`;
  const originalFindMany = prisma.knowledgeGraphRun.findMany;
  let raced = false;
  Reflect.set(prisma.knowledgeGraphRun, "findMany", async (...args: unknown[]) => {
    const rows = await originalFindMany.apply(prisma.knowledgeGraphRun, args as never);
    if (!raced && rows.some((row) => row.id === retryReconcileRun)) {
      raced = true;
      rejectResolve = true;
      await assert.rejects(() => knowledge.process({ runId: retryReconcileRun, attempt: 0 }));
      await assert.rejects(() => knowledge.process({ runId: retryReconcileRun, attempt: 1 }));
      rejectResolve = false;
    }
    return rows;
  });
  try {
    await knowledge.reconcile();
  } finally {
    Reflect.set(prisma.knowledgeGraphRun, "findMany", originalFindMany);
  }
  const afterRace = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: retryReconcileRun } });
  check("KG-REL-04b reconcile 读取后并发领取不覆盖执行计数", raced && afterRace.status === "failed" && (afterRace.stats as { executionAttempts?: number }).executionAttempts === 2 && !jobs.some((job) => job.runId === retryReconcileRun && job.attempt > 0), JSON.stringify(afterRace.stats));

  const legacy = await seedSpace("KG reliability legacy lease", ["LEGACY"]);
  const legacyRun = await knowledge.requestBuild(legacy.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await prisma.$executeRaw`UPDATE knowledge_graph_runs SET status='running', started_at=now()-interval '1 minute', lease_until=now()-interval '1 second', stats=jsonb_set(stats,'{executionAttempts}','null'::jsonb) WHERE id=${legacyRun}::uuid`;
  await knowledge.reconcile();
  const afterLegacy = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: legacyRun } });
  check("KG-REL-04c 旧 running 无计数租约过期直接终败不重获预算", afterLegacy.status === "failed" && afterLegacy.errorMessage === "worker lease expired and execution attempts exhausted", JSON.stringify({ status: afterLegacy.status, error: afterLegacy.errorMessage }));

  const manualRun = await knowledge.requestBuild(retry.spaceId, { full: true, trigger: "manual", resetRetry: true });
  const reset = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: retry.pageIds[0]! } });
  check("KG-REL-05 手动构建重置耗尽状态", reset.attempts === 0 && reset.nextAttemptAt === null && await prisma.knowledgeRunPage.count({ where: { runId: manualRun } }) === 1);

  const partial = await seedSpace("KG reliability partial", ["GOOD", "FAIL"]);
  const partialRun = await knowledge.requestBuild(partial.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: partialRun, attempt: 0 });
  const partialStatus = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: partialRun } });
  const pageStatuses = await prisma.knowledgeRunPage.findMany({ where: { runId: partialRun }, orderBy: { pageId: "asc" } });
  const remainingDirty = await prisma.knowledgeDirtyPage.findMany({ where: { spaceId: partial.spaceId } });
  check("KG-REL-06 单页失败不阻断其他页发布", partialStatus.status === "published" && pageStatuses.some((row) => row.status === "extracted") && pageStatuses.some((row) => row.status === "failed") && remainingDirty.length === 1 && remainingDirty[0]?.pageId === partial.pageIds[1], JSON.stringify({ status: partialStatus.status, pages: pageStatuses.map((row) => row.status), dirty: remainingDirty.map((row) => row.pageId) }));
  check("KG-REL-07 发布统计保留失败页并记录成功节点", (partialStatus.stats as { failedPages?: number; nodes?: number })?.failedPages === 1 && (partialStatus.stats as { nodes?: number })?.nodes === 1, JSON.stringify(partialStatus.stats));

  const dirty = await seedSpace("KG reliability dirty", ["DIRTY"]);
  const created = await pagesService.create(actor, { spaceId: dirty.spaceId, title: "created", content: { markdown: "Zynq-7000 是一种 SoC。" } } as never);
  const createdDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: created.id } });
  check("KG-REL-08 新建正文原子登记 dirty", createdDirty.pageRevision === created.revision && createdDirty.reason === "edited");
  await pagesService.saveContent(actor, created.id, { markdown: "Zynq-7000 使用 AXI 总线。" } as never);
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET attempts=2,next_attempt_at=now()+interval '1 hour' WHERE page_id=${created.id}::uuid`;
  await pagesService.saveContent(actor, created.id, { markdown: "Zynq-7000 通过 AXI 总线访问 PL。" } as never);
  const editedDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: created.id } });
  check("KG-REL-09 改文立即更新快照并重置退避", editedDirty.pageRevision === 3 && editedDirty.attempts === 0 && editedDirty.nextAttemptAt === null && editedDirty.reason === "edited");
  await indexing.indexPage(created.id);
  const indexedDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: created.id } });
  check("KG-REL-10 索引成功登记已索引快照", indexedDirty.reason === "indexed" && indexedDirty.attempts === 0 && indexedDirty.pageRevision === 3);

  await prisma.$executeRaw`DELETE FROM knowledge_dirty_pages WHERE page_id=${created.id}::uuid`;
  const jobId = randomUUID();
  await prisma.$executeRaw`INSERT INTO ingestion_jobs (id,page_id,kind,status) VALUES (${jobId}::uuid,${created.id}::uuid,'note','embedding')`;
  await indexing.markJobFailed(created.id, 4, "probe terminal failure", "PROBE");
  const failedDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: created.id } });
  check("KG-REL-11 索引终败仍保留可补偿 dirty", failedDirty.reason === "index_failed" && failedDirty.pageRevision === 3);

  const missingDirty = await seedSpace("KG reliability missing dirty", ["MISSING-DIRTY"]);
  const missingRun = await knowledge.requestBuild(missingDirty.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await prisma.$executeRaw`DELETE FROM knowledge_dirty_pages WHERE page_id=${missingDirty.pageIds[0]}::uuid`;
  rejectResolve = true;
  await assert.rejects(() => knowledge.process({ runId: missingRun, attempt: 0 }));
  rejectResolve = false;
  const restoredDirty = await prisma.knowledgeDirtyPage.findUnique({ where: { pageId: missingDirty.pageIds[0]! } });
  check("KG-REL-12 full 重建失败会补建缺失 dirty", restoredDirty?.reason === "extract_failed" && restoredDirty.attempts === 1 && !!restoredDirty.nextAttemptAt, JSON.stringify(restoredDirty));

  const unindexed = await seedSpace("KG reliability unindexed", ["UNINDEXED"]);
  await prisma.$executeRaw`DELETE FROM chunks WHERE page_id=${unindexed.pageIds[0]}::uuid`;
  await prisma.$executeRaw`UPDATE pages SET indexed_revision=0 WHERE id=${unindexed.pageIds[0]}::uuid`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET reason='index_failed',attempts=0 WHERE page_id=${unindexed.pageIds[0]}::uuid`;
  const unindexedRun = await knowledge.requestBuild(unindexed.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: unindexedRun, attempt: 0 });
  const unindexedState = await prisma.knowledgeRunPage.findUniqueOrThrow({ where: { runId_pageId: { runId: unindexedRun, pageId: unindexed.pageIds[0]! } } });
  const unindexedDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: unindexed.pageIds[0]! } });
  check("KG-REL-13 未索引页不得 skipped 或清除 index_failed", unindexedState.status === "failed" && unindexedDirty.reason === "index_failed", JSON.stringify({ page: unindexedState.status, dirty: unindexedDirty.reason }));

  const dispatch = await seedSpace("KG reliability dispatch", ["DISPATCH"]);
  const dispatchRun = await knowledge.requestBuild(dispatch.spaceId, { full: true, trigger: "manual" });
  await prisma.$executeRaw`UPDATE knowledge_graph_runs SET created_at=now()-interval '2 minutes' WHERE id=${dispatchRun}::uuid`;
  const dispatchJobsBefore = jobs.filter((job) => job.runId === dispatchRun).length;
  await knowledge.reconcile();
  await knowledge.reconcile();
  await knowledge.reconcile();
  const dispatchState = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: dispatchRun } });
  check("KG-REL-14 发布派发失败有界且不重复建任务", jobs.filter((job) => job.runId === dispatchRun).length === dispatchJobsBefore + 2 && dispatchState.status === "failed" && (dispatchState.stats as { dispatchAttempt?: number }).dispatchAttempt === 2, JSON.stringify({ jobs: jobs.filter((job) => job.runId === dispatchRun).length - dispatchJobsBefore, status: dispatchState.status, stats: dispatchState.stats }));

  const doubleFailure = await seedSpace("KG reliability double failure", ["FAIL-PUBLISH"]);
  const doubleRun = await knowledge.requestBuild(doubleFailure.spaceId, { full: true, trigger: "manual", resetRetry: true });
  const originalPublish = knowledge.publish.bind(knowledge);
  (knowledge as unknown as { publish: () => Promise<void> }).publish = async () => { throw new Error("probe publish failure"); };
  await assert.rejects(() => knowledge.process({ runId: doubleRun, attempt: 0 }));
  (knowledge as unknown as { publish: typeof originalPublish }).publish = originalPublish;
  const doubleDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: doubleFailure.pageIds[0]! } });
  check("KG-REL-15 页失败与发布失败不重复累计退避", doubleDirty.attempts === 1 && !!doubleDirty.nextAttemptAt, JSON.stringify(doubleDirty));

  const stale = await seedSpace("KG reliability stale", ["STALE"]);
  const staleRun1 = await knowledge.requestBuild(stale.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: staleRun1, attempt: 0 });
  const staleCreated = await pagesService.create(actor, { spaceId: stale.spaceId, title: "STALE-NEW", content: { markdown: "Zynq-7000 使用 AXI 总线。" } } as never);
  const staleRun2 = await knowledge.requestBuild(stale.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await pagesService.saveContent(actor, staleCreated.id, { markdown: "Zynq-7000 通过 AXI 总线访问 PL。" } as never);
  await assert.rejects(() => knowledge.process({ runId: staleRun2, attempt: 0 }));
  const stalePublication = await prisma.knowledgeGraphPublication.findUniqueOrThrow({ where: { spaceId: stale.spaceId } });
  const staleDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: staleCreated.id } });
  check("KG-REL-16 抽取后改文使旧 run 失效且不删新 dirty", stalePublication.activeRunId === staleRun1 && staleDirty.pageRevision === 2, JSON.stringify({ active: stalePublication.activeRunId, dirtyRevision: staleDirty.pageRevision }));

  const reviews = await seedSpace("KG reliability review scope", ["RELATION"]);
  const reviewRun1 = await knowledge.requestBuild(reviews.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: reviewRun1, attempt: 0 });
  const reviewGraph1 = await query.graph(actor, reviews.spaceId);
  const reviewNode1 = reviewGraph1.nodes[0]!;
  const reviewRelation1 = reviewGraph1.edges[0]!;
  await query.reviewNode(actor, reviewNode1.id, "rejected");
  await query.reviewRelation(actor, reviewRelation1.key, "rejected");
  const rejectedGraph = await query.graph(actor, reviews.spaceId);
  const reviewRun2 = await knowledge.requestBuild(reviews.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: reviewRun2, attempt: 0 });
  const reviewGraph2 = await query.graph(actor, reviews.spaceId);
  const scopedNode = reviewGraph2.nodes.find((item) => item.id === reviewNode1.id);
  const scopedRelation = reviewGraph2.edges.find((item) => item.key === reviewRelation1.key);
  const oldReviews = await prisma.knowledgeNodeReview.count({ where: { nodeId: reviewNode1.id, runId: reviewRun1, status: "rejected" } });
  check("KG-REL-17 R1 节点与关系审核不污染 R2", rejectedGraph.nodes.every((item) => item.id !== reviewNode1.id) && rejectedGraph.edges.length === 0 && scopedNode?.reviewStatus === "pending" && scopedRelation?.reviewStatus === "pending" && oldReviews === 1, JSON.stringify({ rejected: [rejectedGraph.nodes.length, rejectedGraph.edges.length], next: [scopedNode?.reviewStatus, scopedRelation?.reviewStatus] }));

  let staleReviewRejected = false;
  try {
    await query.reviewNode(actor, reviewNode1.id, "confirmed", undefined, reviewRun1);
    await query.reviewRelation(actor, reviewRelation1.key, "confirmed", undefined, reviewRun1);
  } catch (error) { staleReviewRejected = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-37 旧发布版审核请求返回 409", staleReviewRejected);

  const reviewGraphCursor = (await query.graph(actor, reviews.spaceId, { limit: 1 })).nextCursor;
  const extraNodeEvidenceId = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO knowledge_evidence (id,run_id,node_id,page_id,chunk_id,page_revision,index_version,content_hash,quote,quote_hash,start_offset,end_offset,confidence)
    SELECT ${extraNodeEvidenceId}::uuid,run_id,node_id,page_id,chunk_id,page_revision,index_version,content_hash,quote,quote_hash,start_offset+1,end_offset+1,confidence
      FROM knowledge_evidence WHERE run_id=${reviewRun2}::uuid LIMIT 1`;
  const evidencePage = await query.node(actor, reviewNode1.id, undefined, 1, reviewRun2);
  const curation0 = Number((await prisma.space.findUniqueOrThrow({ where: { id: reviews.spaceId }, select: { curationVersion: true } })).curationVersion);
  await query.reviewNode(actor, reviewNode1.id, "confirmed", undefined, reviewRun2);
  const curation1 = Number((await prisma.space.findUniqueOrThrow({ where: { id: reviews.spaceId }, select: { curationVersion: true } })).curationVersion);
  let reviewGraphConflict = false;
  let reviewEvidenceConflict = false;
  try { await query.graph(actor, reviews.spaceId, { cursor: reviewGraphCursor ?? undefined, limit: 1 }); }
  catch (error) { reviewGraphConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  try { await query.node(actor, reviewNode1.id, evidencePage.nextCursor ?? undefined, 1, reviewRun2); }
  catch (error) { reviewEvidenceConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-38 审核精确升版并使图谱与证据游标失效", curation1 === curation0 + 1 && !!reviewGraphCursor && reviewGraphConflict && !!evidencePage.nextCursor && reviewEvidenceConflict, JSON.stringify({ curation0, curation1, graph: reviewGraphCursor, evidence: evidencePage.nextCursor }));

  const racePrisma = new PrismaService();
  await racePrisma.$connect();
  const raceRun = await knowledge.requestBuild(reviews.spaceId, { full: true, trigger: "manual", resetRetry: true });
  const originalRacePublish = knowledge.publish.bind(knowledge);
  (knowledge as unknown as { publish: () => Promise<void> }).publish = async () => undefined;
  await knowledge.process({ runId: raceRun, attempt: 0 });
  (knowledge as unknown as { publish: typeof originalRacePublish }).publish = originalRacePublish;
  const raceLease = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: raceRun } });
  let releasePublicationLock!: () => void;
  let markPublicationLocked!: () => void;
  const publicationLocked = new Promise<void>((resolve) => { markPublicationLocked = resolve; });
  const unlock = new Promise<void>((resolve) => { releasePublicationLock = resolve; });
  const lockHolder = racePrisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT space_id FROM knowledge_graph_publications WHERE space_id=${reviews.spaceId}::uuid FOR UPDATE`;
    markPublicationLocked();
    await unlock;
  }, { timeout: 30_000 });
  await publicationLocked;
  const publisher = (knowledge as unknown as { publish: (runId: string, leaseToken: string, stats: Record<string, never>) => Promise<void> })
    .publish(raceRun, raceLease.leaseToken!, {});
  let publisherWaiting = false;
  for (let i = 0; i < 100 && !publisherWaiting; i++) {
    const rows = await prisma.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query LIKE '%knowledge_graph_publications%FOR UPDATE%'`;
    publisherWaiting = rows[0]?.waiting === 1n;
    if (!publisherWaiting) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const conflictMapper = query as unknown as { rethrowReviewConflict: (error: unknown) => never };
  const originalConflictMapper = conflictMapper.rethrowReviewConflict.bind(query);
  let reviewPrismaCode: string | undefined;
  let reviewDatabaseCode: string | undefined;
  conflictMapper.rethrowReviewConflict = (error: unknown) => {
    const failure = error as { code?: string; meta?: { code?: string } };
    reviewPrismaCode = failure.code;
    reviewDatabaseCode = failure.meta?.code;
    return originalConflictMapper(error);
  };
  const reviewer = query.reviewNode(actor, reviewNode1.id, "confirmed", undefined, reviewRun2);
  let reviewerWaiting = false;
  for (let i = 0; i < 100 && !reviewerWaiting; i++) {
    const rows = await prisma.$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query LIKE '%SELECT id FROM spaces%'`;
    reviewerWaiting = rows[0]?.waiting === 1n;
    if (!reviewerWaiting) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  releasePublicationLock();
  const [reviewerResult, publisherResult, lockHolderResult] = await Promise.allSettled([reviewer, publisher, lockHolder]);
  const racePublished = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: raceRun } });
  const racePublication = await prisma.knowledgeGraphPublication.findUniqueOrThrow({ where: { spaceId: reviews.spaceId } });
  const reviewConflict = reviewerResult.status === "rejected" && (reviewerResult.reason as { getStatus?: () => number })?.getStatus?.() === 409;
  const reviewRetry = reviewConflict ? await query.reviewNode(actor, reviewNode1.id, "confirmed", undefined, raceRun) : null;
  const raceReview = await prisma.knowledgeNodeReview.findUnique({ where: { nodeId_runId: { nodeId: reviewNode1.id, runId: raceRun } } });
  check("KG-REL-23 发布先获锁时审核 40001 映射 409 且按新版本重试成功", publisherWaiting && reviewerWaiting && reviewPrismaCode === "P2010" && reviewDatabaseCode === "40001" && reviewConflict && reviewRetry?.ok === true && publisherResult.status === "fulfilled" && lockHolderResult.status === "fulfilled" && racePublished.status === "published" && racePublication.activeRunId === raceRun && raceReview?.status === "confirmed", JSON.stringify({ publisherWaiting, reviewerWaiting, prismaCode: reviewPrismaCode, databaseCode: reviewDatabaseCode, reviewer: reviewerResult.status === "rejected" ? String(reviewerResult.reason) : reviewerResult.status, retry: reviewRetry, publisher: publisherResult.status === "rejected" ? String(publisherResult.reason) : publisherResult.status, lockHolder: lockHolderResult.status === "rejected" ? String(lockHolderResult.reason) : lockHolderResult.status, run: racePublished.status, active: racePublication.activeRunId, review: raceReview?.status }));
  const staleWriter = knowledge as unknown as {
    persistPage: (...args: never[]) => Promise<unknown>;
    clearRunPageEvidence: (...args: never[]) => Promise<unknown>;
    markPage: (...args: never[]) => Promise<unknown>;
    cloneBase: (...args: never[]) => Promise<unknown>;
  };
  const staleWrites = await Promise.allSettled([
    staleWriter.persistPage(raceRun, {} as never, [], [], [], [], null, raceLease.leaseToken!),
    staleWriter.clearRunPageEvidence(raceRun, reviews.pageIds[0]!, raceLease.leaseToken!),
    staleWriter.markPage(raceRun, reviews.pageIds[0]!, "extracted", raceLease.leaseToken!),
    staleWriter.cloneBase(raceRun, reviewRun2, raceLease.leaseToken!),
  ]);
  check("KG-REL-39 发布后旧租约的证据、关系和页状态写入全部失败", staleWrites.every((result) => result.status === "rejected" && /租约已失效/.test(String(result.reason))), JSON.stringify(staleWrites.map((result) => result.status === "rejected" ? String(result.reason) : "fulfilled")));
  await racePrisma.$disconnect();

  const retained = await seedSpace("KG reliability retained full", ["RETAINED-GOOD", "RETAINED-SECOND"]);
  const retainedRun1 = await knowledge.requestBuild(retained.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: retainedRun1, attempt: 0 });
  const retainedNode1 = (await query.graph(actor, retained.spaceId)).nodes[0]!;
  await prisma.$executeRaw`UPDATE pages SET title='RETAINED-FAIL', revision=revision+1, indexed_revision=revision+1 WHERE id=${retained.pageIds[1]}::uuid`;
  await prisma.$executeRaw`UPDATE chunks SET title='RETAINED-FAIL' WHERE page_id=${retained.pageIds[1]}::uuid`;
  await prisma.$executeRaw`UPDATE spaces SET graph_generation=graph_generation+1 WHERE id=${retained.spaceId}::uuid`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET page_revision=2, reason='edited' WHERE page_id=${retained.pageIds[1]}::uuid`;
  const retainedRun2 = await knowledge.requestBuild(retained.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: retainedRun2, attempt: 0 });
  const retainedEvidence = await query.node(actor, retainedNode1.id, undefined, 200, retainedRun2);
  const retainedState = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: retainedRun2 } });
  const retainedRows = await prisma.knowledgeEvidence.findMany({ where: { runId: retainedRun2 }, select: { pageId: true } });
  check("KG-REL-18 full 单页失败保留上一版证据", retainedEvidence.evidence.some((item) => item.pageId === retained.pageIds[1]), JSON.stringify({ evidence: retainedEvidence.evidence.map((item) => item.pageId), rows: retainedRows, stats: retainedState.stats, pages: retained.pageIds }));

  const retainedOriginal = env.knowledge.retainRuns;
  env.knowledge.retainRuns = 1;
  try {
    const rotation = await seedSpace("KG reliability retention lineage", ["RETENTION"]);
    const rotationRun1 = await knowledge.requestBuild(rotation.spaceId, { full: true, trigger: "manual", resetRetry: true });
    await knowledge.process({ runId: rotationRun1, attempt: 0 });
    const rotationNode = (await query.graph(actor, rotation.spaceId)).nodes[0]!;
    const rotationRun2 = await knowledge.requestBuild(rotation.spaceId, { full: true, trigger: "manual", resetRetry: true });
    await knowledge.process({ runId: rotationRun2, attempt: 0 });
    const rotationCreated = await prisma.knowledgeNode.findUniqueOrThrow({ where: { id: rotationNode.id }, select: { createdInRunId: true } });
    const rotationEvidence = await prisma.knowledgeEvidence.findFirstOrThrow({ where: { nodeId: rotationNode.id, runId: rotationRun2 }, select: { chunkId: true } });
    const retiredRun = randomUUID();
    const orphanNode = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO knowledge_graph_runs (id,space_id,status,trigger,base_generation,extractor_version,prompt_version,schema_version,created_at)
      VALUES (${retiredRun}::uuid,${rotation.spaceId}::uuid,'failed','manual',0,'probe','probe','probe',now()-interval '1 hour')`;
    await prisma.$executeRaw`
      INSERT INTO knowledge_nodes (id,space_id,type,name,normalized_name,sense,created_in_run_id)
      VALUES (${orphanNode}::uuid,${rotation.spaceId}::uuid,'concept','无证据节点','无证据节点','探针',${retiredRun}::uuid)`;
    const replacementContent = JSON.stringify({ schema: "markdown-v1", markdown: "" });
    await prisma.$executeRaw`
      UPDATE pages SET content=${replacementContent}::jsonb, revision=revision+1
       WHERE id=${rotation.pageIds[0]}::uuid`;
    await indexing.indexPage(rotation.pageIds[0]!);
    const preservedEvidence = await prisma.knowledgeEvidence.findFirstOrThrow({ where: { nodeId: rotationNode.id, runId: rotationRun2 }, select: { chunkId: true } });
    check("KG-REL-46 重索引不删除或置空图谱证据引用的旧 chunk", preservedEvidence.chunkId === rotationEvidence.chunkId && preservedEvidence.chunkId !== null, JSON.stringify({ before: rotationEvidence.chunkId, after: preservedEvidence.chunkId }));
    const rotationRun3 = await knowledge.requestBuild(rotation.spaceId, { full: true, trigger: "manual", resetRetry: true });
    await knowledge.process({ runId: rotationRun3, attempt: 0 });
    const rotationAfter = await prisma.knowledgeNode.findUnique({ where: { id: rotationNode.id }, select: { createdInRunId: true } });
    const rotationCounts = await prisma.$queryRaw<{ runs: bigint; null_nodes: bigint; null_aliases: bigint; evidence: bigint }[]>`
      SELECT (SELECT count(*) FROM knowledge_graph_runs WHERE space_id=${rotation.spaceId}::uuid) AS runs,
             (SELECT count(*) FROM knowledge_nodes WHERE space_id=${rotation.spaceId}::uuid AND created_in_run_id IS NULL) AS null_nodes,
             (SELECT count(*) FROM knowledge_node_aliases a JOIN knowledge_nodes n ON n.id=a.node_id WHERE n.space_id=${rotation.spaceId}::uuid AND a.created_in_run_id IS NULL) AS null_aliases,
             (SELECT count(*) FROM knowledge_evidence WHERE run_id=${rotationRun3}::uuid) AS evidence`;
    check("KG-REL-42 保留期清理重绑定存活来源且删除无证据节点", rotationCreated.createdInRunId === rotationRun2 && rotationCounts[0]?.runs === 1n && rotationCounts[0]?.null_nodes === 0n && rotationCounts[0]?.null_aliases === 0n && await prisma.knowledgeNode.findUnique({ where: { id: orphanNode } }) === null, JSON.stringify({ before: rotationCreated.createdInRunId, after: rotationAfter?.createdInRunId ?? null, counts: { runs: Number(rotationCounts[0]?.runs ?? 0n), null_nodes: Number(rotationCounts[0]?.null_nodes ?? 0n), null_aliases: Number(rotationCounts[0]?.null_aliases ?? 0n), evidence: Number(rotationCounts[0]?.evidence ?? 0n) } }));
    check("KG-REL-45 删除旧运行前清除仅存于退休运行证据的节点", rotationAfter === null, JSON.stringify({ node: rotationAfter, counts: { null_nodes: Number(rotationCounts[0]?.null_nodes ?? 0n), null_aliases: Number(rotationCounts[0]?.null_aliases ?? 0n) } }));
    check("KG-REL-47 退休证据删除后回收失去引用的旧 chunk", rotationEvidence.chunkId !== null && await prisma.chunk.findUnique({ where: { id: rotationEvidence.chunkId } }) === null, JSON.stringify({ chunkId: rotationEvidence.chunkId }));

    const nullable = await seedSpace("KG reliability nullable lineage", ["RELATION-NULL"]);
    const nullableRun1 = await knowledge.requestBuild(nullable.spaceId, { full: true, trigger: "manual", resetRetry: true });
    await knowledge.process({ runId: nullableRun1, attempt: 0 });
    const nullableNodes = (await query.graph(actor, nullable.spaceId)).nodes;
    const nullableRelations = await prisma.$queryRaw<{ id: string; relation_key: string }[]>`
      SELECT id, rtrim(relation_key) AS relation_key FROM knowledge_relations WHERE run_id=${nullableRun1}::uuid`;
    await prisma.$executeRaw`UPDATE knowledge_nodes SET created_in_run_id=NULL WHERE space_id=${nullable.spaceId}::uuid`;
    for (const item of nullableNodes) {
      await prisma.$executeRaw`
        INSERT INTO knowledge_node_aliases (id,node_id,alias,normalized_alias,created_in_run_id)
        VALUES (${randomUUID()}::uuid,${item.id}::uuid,${`${item.name}-alias`},${`${item.name}-alias`},NULL)`;
      await prisma.knowledgeNodeReview.create({ data: { nodeId: item.id, runId: nullableRun1, status: "confirmed", reviewedBy: userId } });
    }
    for (const item of nullableRelations) {
      await prisma.$executeRaw`
        INSERT INTO knowledge_relation_reviews (relation_key,run_id,status,reviewed_by)
        VALUES (${item.relation_key}::char(64),${nullableRun1}::uuid,'confirmed',${userId}::uuid)`;
    }
    const nullableContent = JSON.stringify({ schema: "markdown-v1", markdown: "" });
    await prisma.$executeRaw`UPDATE pages SET content=${nullableContent}::jsonb, revision=revision+1 WHERE id=${nullable.pageIds[0]}::uuid`;
    await indexing.indexPage(nullable.pageIds[0]!);
    const nullableRun2 = await knowledge.requestBuild(nullable.spaceId, { full: true, trigger: "manual", resetRetry: true });
    await knowledge.process({ runId: nullableRun2, attempt: 0 });
    const nullableCounts = await prisma.$queryRaw<{ nodes: bigint; aliases: bigint; relations: bigint; node_reviews: bigint; relation_reviews: bigint }[]>`
      SELECT (SELECT count(*) FROM knowledge_nodes WHERE space_id=${nullable.spaceId}::uuid) AS nodes,
             (SELECT count(*) FROM knowledge_node_aliases a JOIN knowledge_nodes n ON n.id=a.node_id WHERE n.space_id=${nullable.spaceId}::uuid) AS aliases,
             (SELECT count(*) FROM knowledge_relations WHERE space_id=${nullable.spaceId}::uuid) AS relations,
             (SELECT count(*) FROM knowledge_node_reviews WHERE run_id=${nullableRun1}::uuid) AS node_reviews,
             (SELECT count(*) FROM knowledge_relation_reviews WHERE run_id=${nullableRun1}::uuid) AS relation_reviews`;
    check("KG-REL-48 历史 NULL 来源节点及 alias/relation/review 随退休证据级联清除", nullableNodes.length === 2 && nullableRelations.length === 1 && Object.values(nullableCounts[0] ?? {}).every((value) => value === 0n), JSON.stringify(Object.fromEntries(Object.entries(nullableCounts[0] ?? {}).map(([key, value]) => [key, Number(value)]))));
  } finally {
    env.knowledge.retainRuns = retainedOriginal;
  }

  const exhaustedBase = await seedSpace("KG reliability exhausted baseline", ["EXHAUSTED-BASE", "OTHER-BASE"]);
  const exhaustedRun1 = await knowledge.requestBuild(exhaustedBase.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await knowledge.process({ runId: exhaustedRun1, attempt: 0 });
  const exhaustedNode = (await query.graph(actor, exhaustedBase.spaceId)).nodes[0]!;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET attempts=2,next_attempt_at=NULL WHERE page_id=${exhaustedBase.pageIds[0]}::uuid`;
  await prisma.$executeRaw`UPDATE pages SET revision=revision+1 WHERE id=${exhaustedBase.pageIds[1]}::uuid`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET page_revision=2,attempts=0,next_attempt_at=NULL WHERE page_id=${exhaustedBase.pageIds[1]}::uuid`;
  await prisma.$executeRaw`UPDATE spaces SET graph_generation=graph_generation+1 WHERE id=${exhaustedBase.spaceId}::uuid`;
  const exhaustedRun2 = await knowledge.requestBuild(exhaustedBase.spaceId, { trigger: "index" });
  await knowledge.process({ runId: exhaustedRun2, attempt: 0 });
  const exhaustedEvidence = await query.node(actor, exhaustedNode.id, undefined, 200, exhaustedRun2);
  check("KG-REL-19 耗尽 dirty 页在其他页发布后仍保留证据", exhaustedEvidence.evidence.some((item) => item.pageId === exhaustedBase.pageIds[0]), JSON.stringify(exhaustedEvidence.evidence.map((item) => item.pageId)));

  const versionRace = await seedSpace("KG reliability index version race", ["VERSION-RACE"]);
  const versionRun = await knowledge.requestBuild(versionRace.spaceId, { full: true, trigger: "manual", resetRetry: true });
  await prisma.$executeRaw`UPDATE pages SET index_version=2 WHERE id=${versionRace.pageIds[0]}::uuid`;
  const versionChunkId = randomUUID();
  await prisma.$executeRaw`INSERT INTO chunks (id,page_id,ordinal,index_version,title,text,token_count,anchor)
    VALUES (${versionChunkId}::uuid,${versionRace.pageIds[0]}::uuid,1,2,'VERSION-RACE','Zynq-7000 是一种 SoC。',30,'{}'::jsonb)`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET index_version=2,attempts=1,next_attempt_at=now()+interval '1 hour',reason='indexed' WHERE page_id=${versionRace.pageIds[0]}::uuid`;
  await prisma.$executeRaw`UPDATE spaces SET graph_generation=graph_generation+1 WHERE id=${versionRace.spaceId}::uuid`;
  await assert.rejects(() => knowledge.process({ runId: versionRun, attempt: 0 }));
  const versionDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: versionRace.pageIds[0]! } });
  check("KG-REL-20 旧索引快照失败不耗尽新快照", versionDirty.indexVersion === 2 && versionDirty.attempts === 1 && versionDirty.reason === "indexed" && versionDirty.nextAttemptAt !== null, JSON.stringify(versionDirty));

  const cursorSpace = await seedSpace("KG reliability run cursor", ["CURSOR"]);
  const cursorRunIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    cursorRunIds.push(id);
    await prisma.$executeRaw`INSERT INTO knowledge_graph_runs (id,space_id,status,trigger,base_generation,extractor_version,prompt_version,schema_version)
      VALUES (${id}::uuid,${cursorSpace.spaceId}::uuid,'failed','manual',0,'probe','probe','probe')`;
  }
  const cursorTimes = ["2026-01-01 00:00:00.123900+00", "2026-01-01 00:00:00.123100+00", "2026-01-01 00:00:00.122900+00"];
  for (let i = 0; i < cursorRunIds.length; i++) await prisma.$executeRaw`UPDATE knowledge_graph_runs SET created_at=${cursorTimes[i]}::timestamptz WHERE id=${cursorRunIds[i]}::uuid`;
  const pagedRunIds: string[] = [];
  let runCursor: string | undefined;
  let issuedCursor = "";
  let sawMicroCursor = false;
  for (let i = 0; i < 3; i++) {
    const page = await query.listRuns(actor, cursorSpace.spaceId, runCursor, 1);
    pagedRunIds.push(page.items[0]!.id);
    issuedCursor = page.nextCursor ?? "";
    if (/\.\d{6}Z\|[0-9a-f-]{36}$/.test(issuedCursor)) sawMicroCursor = true;
    runCursor = page.nextCursor ?? undefined;
  }
  let invalidCursorRejected = false;
  try { await query.listRuns(actor, cursorSpace.spaceId, "2026-01-01T00:00:00.123900Z|not-a-uuid", 1); }
  catch { invalidCursorRejected = true; }
  check("KG-REL-21 运行游标保留微秒且校验 UUID", pagedRunIds.length === 3 && new Set(pagedRunIds).size === 3 && sawMicroCursor && invalidCursorRejected, JSON.stringify({ pagedRunIds, issuedCursor }));

  const deepSpace = await seedSpace("KG reliability deep ACL", []);
  const deepUserId = "10000000-0000-0000-0000-000000000002";
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${deepUserId}::uuid,'deep@probe.kh.local','deep','x') ON CONFLICT (id) DO NOTHING`;
  await prisma.$executeRaw`INSERT INTO space_members (space_id,user_id,role) VALUES (${deepSpace.spaceId}::uuid,${deepUserId}::uuid,'viewer') ON CONFLICT (space_id,user_id) DO NOTHING`;
  let parentId: string | null = null;
  let deepPageId = "";
  for (let i = 0; i < 70; i++) {
    deepPageId = randomUUID();
    await prisma.$executeRaw`INSERT INTO pages (id,space_id,parent_id,type,title,content,created_by,updated_by)
      VALUES (${deepPageId}::uuid,${deepSpace.spaceId}::uuid,${parentId}::uuid,'note',${`deep-${i}`},'{}'::jsonb,${deepUserId}::uuid,${deepUserId}::uuid)`;
    if (i === 0) await prisma.$executeRaw`INSERT INTO page_acl (page_id,user_id,level,granted_by) VALUES (${deepPageId}::uuid,${deepUserId}::uuid,'none',${deepUserId}::uuid)`;
    parentId = deepPageId;
  }
  const deepActor = { id: deepUserId, email: "deep@probe.kh.local", name: "deep", isSystemAdmin: false, kind: "member" } as never;
  const deepLevel = await acl.effectiveLevel(deepActor, deepPageId);
  const deepVisible = await acl.visiblePageIdsFor(deepActor, [deepPageId]);
  check("KG-REL-22 超过 64 层祖先 ACL 例外仍然生效", deepLevel === "none" && !deepVisible.has(deepPageId), JSON.stringify({ deepLevel, visible: deepVisible.has(deepPageId) }));

  const empty = await seedSpace("KG reliability empty indexed", []);
  finalProbeSpaces.push(empty.spaceId);
  const emptyPage = await pagesService.create(actor, { spaceId: empty.spaceId, title: "EMPTY-INDEXED", content: { markdown: "" } } as never);
  const emptyDirty = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: emptyPage.id } });
  check("KG-REL-28 空笔记创建仍原子登记 dirty", emptyDirty.pageRevision === emptyPage.revision && emptyDirty.reason === "edited", JSON.stringify(emptyDirty));
  rejectResolve = true;
  let emptyIndexed = true;
  try { await indexing.indexPage(emptyPage.id); } catch { emptyIndexed = false; }
  rejectResolve = false;
  const emptyState = await prisma.page.findUniqueOrThrow({ where: { id: emptyPage.id } });
  const emptyChunks = await prisma.chunk.count({ where: { pageId: emptyPage.id, indexVersion: emptyState.indexVersion } });
  check("KG-REL-24 合法空笔记零 chunk 仍完成索引", emptyIndexed && emptyState.indexedRevision === emptyState.revision && emptyChunks === 0, JSON.stringify({ revision: emptyState.revision, indexedRevision: emptyState.indexedRevision, chunks: emptyChunks }));
  check("KG-REL-29 空笔记索引不依赖嵌入服务", emptyIndexed);

  const restoreBudget = await seedSpace("KG reliability restore budget", ["RESTORE-BUDGET"]);
  finalProbeSpaces.push(restoreBudget.spaceId);
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET attempts=2,next_attempt_at=now()+interval '1 hour' WHERE page_id=${restoreBudget.pageIds[0]}::uuid`;
  await acl.softDeleteSubtree(actor, restoreBudget.pageIds[0]!);
  const deletedBudget = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: restoreBudget.pageIds[0]! } });
  await acl.restoreSubtree(actor, restoreBudget.pageIds[0]!);
  const restoredBudget = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: restoreBudget.pageIds[0]! } });
  check("KG-REL-25 删除与恢复重置耗尽的重试预算", deletedBudget.attempts === 0 && deletedBudget.nextAttemptAt === null && restoredBudget.attempts === 0 && restoredBudget.nextAttemptAt === null && restoredBudget.reason === "restored", JSON.stringify({ deletedBudget, restoredBudget }));

  const hashSpace = await seedSpace("KG reliability current content hash", ["CURRENT-HASH"]);
  finalProbeSpaces.push(hashSpace.spaceId);
  const changedContent = JSON.stringify({ schema: "markdown-v1", markdown: "改文后尚未重新索引。" });
  await prisma.$executeRaw`UPDATE pages SET content=${changedContent}::jsonb, revision=revision+1 WHERE id=${hashSpace.pageIds[0]}::uuid`;
  await acl.softDeleteSubtree(actor, hashSpace.pageIds[0]!);
  const deletedHash = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: hashSpace.pageIds[0]! } });
  await acl.restoreSubtree(actor, hashSpace.pageIds[0]!);
  const restoredHash = await prisma.knowledgeDirtyPage.findUniqueOrThrow({ where: { pageId: hashSpace.pageIds[0]! } });
  const expectedHash = (await prisma.$queryRaw<{ content_hash: string }[]>`SELECT encode(sha256(convert_to(content::text,'UTF8')),'hex') AS content_hash FROM pages WHERE id=${hashSpace.pageIds[0]}::uuid`)[0]!.content_hash;
  check("KG-REL-27 改文未重索引时删除恢复写入当前内容哈希", deletedHash.contentHash === expectedHash && restoredHash.contentHash === expectedHash && deletedHash.attempts === 0 && restoredHash.attempts === 0, JSON.stringify({ expectedHash, deletedHash, restoredHash }));

  const rotationSpaceIds: string[] = [];
  for (let i = 0; i < 25; i++) {
    const item = await seedSpace(`KG reliability rotation ${i}`, [`ROTATION-${i}`]);
    rotationSpaceIds.push(item.spaceId);
  }
  finalProbeSpaces.push(...rotationSpaceIds);
  const originalRequestBuild = knowledge.requestBuild.bind(knowledge);
  const rotated: string[] = [];
  let requestCalls = 0;
  (knowledge as unknown as { requestBuild: (spaceId: string) => Promise<string> }).requestBuild = async (id: string) => {
    requestCalls += 1;
    if (requestCalls <= 20) { rotated.push(id); throw new Error("probe first batch failure"); }
    rotated.push(id);
    return randomUUID();
  };
  try {
    (knowledge as unknown as { dirtySpaceCursor: string }).dirtySpaceCursor = "00000000-0000-0000-0000-000000000000";
    for (let i = 0; i < 10 && !rotationSpaceIds.every((id) => rotated.includes(id)); i += 1) await knowledge.reconcile();
  } finally {
    (knowledge as unknown as { requestBuild: typeof originalRequestBuild }).requestBuild = originalRequestBuild;
  }
  const rotationSelected = rotated.filter((id) => rotationSpaceIds.includes(id));
  const failedBatch = rotated.slice(0, 20);
  const laterSelected = rotated.slice(20);
  const laterRotationSelected = laterSelected.filter((id) => rotationSpaceIds.includes(id));
  check("KG-REL-26 超过 20 个 dirty 空间按 keyset 轮转无饥饿", failedBatch.length === 20 && new Set(failedBatch).size === 20 && rotationSelected.length === 25 && rotationSpaceIds.every((id) => rotated.includes(id)), JSON.stringify({ count: rotated.length, unique: new Set(rotated).size, selected: rotationSelected.length, later: laterRotationSelected.length }));
  const axisBus = { name: "AXI 总线", aliases: [], normalizedName: "axi 总线", type: "concept", sense: "接口", description: "", confidence: 0.95, evidence: [] } as const;
  const fpgaLogic = { name: "FPGA 可编程逻辑", aliases: [], normalizedName: "fpga 可编程逻辑", type: "component", sense: "逻辑", description: "", confidence: 0.95, evidence: [] } as const;
  const axisShort = { ...axisBus, name: "AXI", normalizedName: "axi" };
  const directionOk = supportsRelationQuote(axisBus, fpgaLogic, "uses", "AXI 总线使用 FPGA 可编程逻辑。")
    && !supportsRelationQuote(fpgaLogic, axisBus, "uses", "AXI 总线使用 FPGA 可编程逻辑。")
    && !supportsRelationQuote(axisShort, axisBus, "uses", "AXI 使用 AXI 总线。");
  check("KG-REL-30 关系方向按最长非重叠实体匹配", directionOk);

  let activeSweeps = 0;
  let maxActiveSweeps = 0;
  let sweepCalls = 0;
  let caughtSweepErrors = 0;
  let releaseSweep!: () => void;
  let sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve; });
  let rejectFirstSweep = true;
  const sweeper = createReconcileSweeper(async () => {
    sweepCalls += 1;
    activeSweeps += 1;
    maxActiveSweeps = Math.max(maxActiveSweeps, activeSweeps);
    try {
      await sweepGate;
      if (rejectFirstSweep) throw new Error("probe reconcile rejection");
    } finally {
      activeSweeps -= 1;
    }
  }, () => { caughtSweepErrors += 1; }, 60000);
  sweeper.start();
  const firstSweep = sweeper.run();
  const concurrentSweep = sweeper.run();
  releaseSweep();
  await Promise.all([firstSweep, concurrentSweep]);
  rejectFirstSweep = false;
  sweepGate = Promise.resolve();
  await sweeper.run();
  sweeper.stop();
  await sweeper.run();
  check("KG-REL-31 周期对账吸收异常且禁止重入", maxActiveSweeps === 1 && sweepCalls === 2 && caughtSweepErrors === 1 && activeSweeps === 0, JSON.stringify({ maxActiveSweeps, sweepCalls, caughtSweepErrors }));

  let idleFinished = false;
  let releaseIdleSweep!: () => void;
  const idleGate = new Promise<void>((resolve) => { releaseIdleSweep = resolve; });
  const idleSweeper = createReconcileSweeper(() => idleGate, () => undefined, 60000);
  const idleRun = idleSweeper.run();
  let idleObserved = false;
  const idleWait = idleSweeper.idle().then(() => { idleFinished = true; });
  await Promise.resolve();
  idleObserved = !idleFinished;
  idleSweeper.stop();
  releaseIdleSweep();
  await Promise.all([idleRun, idleWait]);
  check("KG-REL-34 shutdown 等待在途对账结束", idleObserved && idleFinished && activeSweeps === 0);

  const aclSpace = await seedSpace("KG reliability member acl", ["ACL"]);
  const aclUserId = randomUUID();
  probeUserIds.add(aclUserId);
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${aclUserId}::uuid,${`acl-${aclUserId}@kg.local`},'acl probe','x')`;
  const aclVersion = async () => Number((await prisma.space.findUniqueOrThrow({ where: { id: aclSpace.spaceId }, select: { aclVersion: true } })).aclVersion);
  const acl0 = await aclVersion();
  await spacesService.addMember(aclSpace.spaceId, { userId: aclUserId, role: "editor" });
  const acl1 = await aclVersion();
  await assert.rejects(() => spacesService.addMember(aclSpace.spaceId, { userId: aclUserId, role: "editor" }));
  const aclDuplicate = await aclVersion();
  await spacesService.updateMember(aclSpace.spaceId, aclUserId, { role: "viewer" });
  const acl2 = await aclVersion();
  await assert.rejects(() => spacesService.updateMember(aclSpace.spaceId, userId, { role: "viewer" }));
  const aclRejected = await aclVersion();
  await spacesService.removeMember(aclSpace.spaceId, aclUserId);
  const acl3 = await aclVersion();
  check("KG-REL-35 成员变更与 ACL 升版同事务且失败不升版", acl1 === acl0 + 1 && aclDuplicate === acl1 && acl2 === acl1 + 1 && aclRejected === acl2 && acl3 === acl2 + 1, JSON.stringify({ acl0, acl1, aclDuplicate, acl2, aclRejected, acl3 }));
  await pagesService.setAcl(actor, aclSpace.pageIds[0]!, { userId: aclUserId, level: "editor" } as never);
  const acl4 = await aclVersion();
  let aclFailureVersion = acl4;
  try { await pagesService.setAcl(actor, aclSpace.pageIds[0]!, { userId: randomUUID(), level: "editor" } as never); }
  catch { aclFailureVersion = await aclVersion(); }
  await acl.move(actor, aclSpace.pageIds[0]!, null, 0);
  const acl5 = await aclVersion();
  check("KG-REL-40 页面 ACL 与移动原子升版且失败不升版", acl4 === acl3 + 1 && aclFailureVersion === acl4 && acl5 === acl4 + 1, JSON.stringify({ acl3, acl4, aclFailureVersion, acl5 }));

  const metadataSpace = await seedSpace("KG reliability graph metadata ACL", ["METADATA-ACL"]);
  const metadataUserId = randomUUID();
  probeUserIds.add(metadataUserId);
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${metadataUserId}::uuid,${`metadata-${metadataUserId}@kg.local`},'metadata probe','x')`;
  const metadataRun = await knowledge.requestBuild(metadataSpace.spaceId, { full: true, trigger: "manual" });
  const metadataActor = { id: metadataUserId, email: `metadata-${metadataUserId}@kg.local`, name: "metadata probe", isSystemAdmin: false, kind: "member" } as never;
  await pagesService.setAcl(actor, metadataSpace.pageIds[0]!, { userId: metadataUserId, level: "none" } as never);
  let metadataDenied = false;
  try { await query.status(metadataActor, metadataSpace.spaceId); }
  catch (error) { metadataDenied = (error as { getStatus?: () => number }).getStatus?.() === 404; }
  await pagesService.setAcl(actor, metadataSpace.pageIds[0]!, { userId: metadataUserId, level: "viewer" } as never);
  const metadataVisible = await query.status(metadataActor, metadataSpace.spaceId);
  await acl.softDeleteSubtree(actor, metadataSpace.pageIds[0]!);
  let deletedMetadataDenied = false;
  try { await query.status(metadataActor, metadataSpace.spaceId); }
  catch (error) { deletedMetadataDenied = (error as { getStatus?: () => number }).getStatus?.() === 404; }
  check("KG-REL-43 none 与软删授权不泄露图谱运行元数据", metadataDenied && metadataVisible.running?.id === metadataRun && deletedMetadataDenied, JSON.stringify({ denied: metadataDenied, visible: metadataVisible.running?.id, deletedDenied: deletedMetadataDenied }));

  const moveSpace = await seedSpace("KG reliability concurrent move", ["MOVE-A", "MOVE-B"]);
  const moveResults = await Promise.allSettled([
    acl.move(actor, moveSpace.pageIds[0]!, moveSpace.pageIds[1]!, 0),
    acl.move(actor, moveSpace.pageIds[1]!, moveSpace.pageIds[0]!, 0),
  ]);
  const movedPages = await prisma.page.findMany({ where: { spaceId: moveSpace.spaceId }, select: { id: true, parentId: true } });
  const parentById = new Map(movedPages.map((item) => [item.id, item.parentId]));
  const walked = new Set<string>();
  let cursor: string | null = moveSpace.pageIds[0]!;
  let cycle = false;
  while (cursor) {
    if (walked.has(cursor)) { cycle = true; break; }
    walked.add(cursor);
    cursor = parentById.get(cursor) ?? null;
  }
  check("KG-REL-44 并发反向移动串行化且不形成环", moveResults.filter((result) => result.status === "fulfilled").length === 1 && moveResults.some((result) => result.status === "rejected" && (result.reason as { getStatus?: () => number }).getStatus?.() === 403) && !cycle, JSON.stringify({ results: moveResults.map((result) => result.status === "rejected" ? String(result.reason) : result.status), cycle }));

  finalProbeSpaces.push(reviews.spaceId);
  const graphPage = await query.graph(actor, reviews.spaceId, { limit: 1 });
  const graphNext = graphPage.nextCursor;
  await prisma.$executeRaw`UPDATE spaces SET acl_version=acl_version+1 WHERE id=${reviews.spaceId}::uuid`;
  let graphCursorConflict = false;
  try { await query.graph(actor, reviews.spaceId, { cursor: graphNext ?? undefined, limit: 1 }); }
  catch (error) { graphCursorConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-32 ACL 变化使节点图谱游标返回 409", !!graphNext && graphCursorConflict);

  const extraRelationId = randomUUID();
  const extraEvidenceId = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO knowledge_relations (id,run_id,space_id,src_node_id,dst_node_id,type,relation_key,confidence)
    SELECT ${extraRelationId}::uuid,run_id,space_id,src_node_id,dst_node_id,'produces',${"f".repeat(64)},0.8
      FROM knowledge_relations WHERE run_id=(SELECT active_run_id FROM knowledge_graph_publications WHERE space_id=${reviews.spaceId}::uuid) LIMIT 1`;
  await prisma.$executeRaw`
    INSERT INTO knowledge_relation_evidence (id,relation_id,src_evidence_id,dst_evidence_id,quote,quote_hash,start_offset,end_offset)
    SELECT ${extraEvidenceId}::uuid,${extraRelationId}::uuid,src_evidence_id,dst_evidence_id,quote,quote_hash,start_offset,end_offset
      FROM knowledge_relation_evidence WHERE relation_id=(SELECT r.id FROM knowledge_relations r JOIN knowledge_graph_publications p ON p.active_run_id=r.run_id WHERE p.space_id=${reviews.spaceId}::uuid LIMIT 1) LIMIT 1`;
  const reviewRelationPage = await query.relations(actor, reviews.spaceId, { limit: 1 });
  const reviewNodeRelationPage = await query.nodeRelations(actor, reviewRelationPage.items[0]!.src.id, undefined, 1, reviewRelationPage.runId ?? undefined);
  await query.reviewRelation(actor, reviewRelationPage.items[0]!.key, "confirmed", undefined, reviewRelationPage.runId ?? undefined);
  let reviewRelationConflict = false;
  let reviewNodeRelationConflict = false;
  try { await query.relations(actor, reviews.spaceId, { cursor: reviewRelationPage.nextCursor ?? undefined, limit: 1 }); }
  catch (error) { reviewRelationConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  try { await query.nodeRelations(actor, reviewRelationPage.items[0]!.src.id, reviewNodeRelationPage.nextCursor ?? undefined, 1, reviewRelationPage.runId ?? undefined); }
  catch (error) { reviewNodeRelationConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-41 关系审核升版使关系与节点关系游标失效", !!reviewRelationPage.nextCursor && !!reviewNodeRelationPage.nextCursor && reviewRelationConflict && reviewNodeRelationConflict);
  const relationPage = await query.relations(actor, reviews.spaceId, { limit: 1 });
  const relationNext = relationPage.nextCursor;
  const nodeRelationPage = await query.nodeRelations(actor, relationPage.items[0]!.src.id, undefined, 1, relationPage.runId ?? undefined);
  const nodeRelationNext = nodeRelationPage.nextCursor;
  await prisma.$executeRaw`UPDATE spaces SET graph_generation=graph_generation+1 WHERE id=${reviews.spaceId}::uuid`;
  let relationCursorConflict = false;
  try { await query.relations(actor, reviews.spaceId, { cursor: relationNext ?? undefined, limit: 1 }); }
  catch (error) { relationCursorConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-33 图谱代次变化使关系游标返回 409", !!relationNext && relationCursorConflict);
  let nodeRelationCursorConflict = false;
  try { await query.nodeRelations(actor, relationPage.items[0]!.src.id, nodeRelationNext ?? undefined, 1, relationPage.runId ?? undefined); }
  catch (error) { nodeRelationCursorConflict = (error as { getStatus?: () => number }).getStatus?.() === 409; }
  check("KG-REL-36 节点关系游标绑定图谱代次并返回 409", !!nodeRelationNext && nodeRelationCursorConflict);

} catch (error) {
  check("KG-REL-99 探针未异常中断", false, String(error));
} finally {
  for (const id of new Set([...probeSpaceIds, ...finalProbeSpaces])) {
    try { await prisma.$executeRaw`DELETE FROM spaces WHERE id=${id}::uuid`; }
    catch (error) { console.warn(`探针空间清理失败 ${id}: ${String(error)}`); }
  }
  for (const id of probeUserIds) {
    try { await prisma.$executeRaw`DELETE FROM users WHERE id=${id}::uuid`; }
    catch (error) { console.warn(`探针用户清理失败 ${id}: ${String(error)}`); }
  }
  await prisma.$disconnect();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

console.log(`\nPASS=${passed} FAIL=${failed}`);
process.exitCode = failed ? 1 : 0;
