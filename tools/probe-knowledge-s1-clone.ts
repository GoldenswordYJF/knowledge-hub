import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { KnowledgeService } from "../apps/api/src/knowledge/knowledge.service";

const prisma = new PrismaClient();
const input = JSON.parse(process.argv[2]) as { runId?: string; baseRunId: string; spaceId: string };
const targetRunId = input.runId ?? randomUUID();
const service = Object.create(KnowledgeService.prototype) as KnowledgeService;
Object.assign(service, { prisma });
const leaseToken = randomUUID();
const checks: Array<{ name: string; ok: boolean; detail?: unknown }> = [];
const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, detail });

async function main() {
  try {
  if (!input.runId) {
    const [base, space] = await Promise.all([
      prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: input.baseRunId } }),
      prisma.space.findUniqueOrThrow({ where: { id: input.spaceId }, select: { graphGeneration: true } }),
    ]);
    await prisma.knowledgeGraphRun.create({ data: {
      id: targetRunId,
      spaceId: input.spaceId,
      ontologyId: base.ontologyId,
      baseRunId: input.baseRunId,
      baseGeneration: space.graphGeneration,
      extractorVersion: "s1-clone-probe",
      promptVersion: "s1-clone-probe",
      schemaVersion: "s1-clone-probe",
    } });
  }
  const run = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: targetRunId } });
  check("incremental_base", run.baseRunId === input.baseRunId && run.status === "queued", { baseRunId: run.baseRunId, status: run.status });
  await prisma.knowledgeGraphRun.update({ where: { id: targetRunId }, data: { status: "running", leaseToken, leaseUntil: new Date(Date.now() + 120_000) } });
  const first = await (service as unknown as { cloneBase(runId: string, baseRunId: string, leaseToken: string): Promise<{ nodes: number; evidence: number; relations: number }> }).cloneBase(targetRunId, input.baseRunId, leaseToken);
  const second = await (service as unknown as { cloneBase(runId: string, baseRunId: string, leaseToken: string): Promise<{ nodes: number; evidence: number; relations: number }> }).cloneBase(targetRunId, input.baseRunId, leaseToken);
  check("clone_idempotent", JSON.stringify(first) === JSON.stringify(second), { first, second });

  const counts = await prisma.$queryRaw<Record<string, bigint>[]>`SELECT
    (SELECT count(*) FROM knowledge_nodes WHERE run_id = ${input.baseRunId}::uuid) AS knowledge_node,
    (SELECT count(*) FROM knowledge_nodes WHERE run_id = ${targetRunId}::uuid) AS cloned_knowledge_node,
    (SELECT count(*) FROM knowledge_node_aliases a JOIN knowledge_nodes n ON n.id=a.node_id WHERE n.run_id = ${input.baseRunId}::uuid) AS knowledge_node_alias,
    (SELECT count(*) FROM knowledge_node_aliases a JOIN knowledge_nodes n ON n.id=a.node_id WHERE n.run_id = ${targetRunId}::uuid) AS cloned_knowledge_node_alias,
    (SELECT count(*) FROM knowledge_evidence WHERE run_id = ${input.baseRunId}::uuid) AS knowledge_evidence,
    (SELECT count(*) FROM knowledge_evidence WHERE run_id = ${targetRunId}::uuid) AS cloned_knowledge_evidence,
    (SELECT count(*) FROM knowledge_relations WHERE run_id = ${input.baseRunId}::uuid) AS knowledge_relation,
    (SELECT count(*) FROM knowledge_relations WHERE run_id = ${targetRunId}::uuid) AS cloned_knowledge_relation,
    (SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id WHERE r.run_id = ${input.baseRunId}::uuid) AS knowledge_relation_evidence,
    (SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id WHERE r.run_id = ${targetRunId}::uuid) AS cloned_knowledge_relation_evidence,
    (SELECT count(*) FROM knowledge_node_reviews WHERE run_id = ${input.baseRunId}::uuid) AS knowledge_node_review,
    (SELECT count(*) FROM knowledge_node_reviews WHERE run_id = ${targetRunId}::uuid) AS cloned_knowledge_node_review,
    (SELECT count(*) FROM knowledge_relation_reviews WHERE run_id = ${input.baseRunId}::uuid) AS knowledge_relation_review,
    (SELECT count(*) FROM knowledge_relation_reviews WHERE run_id = ${targetRunId}::uuid) AS cloned_knowledge_relation_review`;
  for (const name of ["knowledge_node", "knowledge_node_alias", "knowledge_evidence", "knowledge_relation", "knowledge_relation_evidence", "knowledge_node_review", "knowledge_relation_review"]) {
    const base = Number(counts[0]?.[name] ?? 0);
    const cloned = Number(counts[0]?.[`cloned_${name}`] ?? 0);
    check(`clone_${name}`, base === cloned, { base, cloned });
  }
  const [baseNode, clonedNode] = await Promise.all([
    prisma.knowledgeNode.findFirst({ where: { runId: input.baseRunId }, select: { id: true } }),
    prisma.knowledgeNode.findFirst({ where: { runId: targetRunId }, select: { id: true } }),
  ]);
  check("node_identity_isolated", !!baseNode && !!clonedNode && baseNode.id !== clonedNode.id);
  const [baseAliasNodes, clonedAliasNodes] = await Promise.all([
    prisma.knowledgeNodeAlias.findMany({ where: { node: { runId: input.baseRunId } }, select: { nodeId: true } }),
    prisma.knowledgeNodeAlias.findMany({ where: { node: { runId: targetRunId } }, select: { nodeId: true } }),
  ]);
  const baseAliasIds = new Set(baseAliasNodes.map((row) => row.nodeId));
  check("aliases_bound_to_cloned_nodes", baseAliasNodes.length === clonedAliasNodes.length && clonedAliasNodes.every((row) => !baseAliasIds.has(row.nodeId)), { base: baseAliasNodes.length, cloned: clonedAliasNodes.length });

  const evidence = await prisma.knowledgeEvidence.findFirstOrThrow({ where: { runId: input.baseRunId }, select: { pageId: true, pageRevision: true, indexVersion: true, contentHash: true } });
  await prisma.knowledgeRunPage.upsert({ where: { runId_pageId: { runId: targetRunId, pageId: evidence.pageId } }, create: { runId: targetRunId, pageId: evidence.pageId, pageRevision: evidence.pageRevision, indexVersion: evidence.indexVersion, contentHash: evidence.contentHash, status: "failed" }, update: { status: "failed" } });
  let blocked = false;
  try {
    await (service as unknown as { publish(runId: string, leaseToken: string, stats: Record<string, unknown>): Promise<void> }).publish(targetRunId, leaseToken, {});
  } catch (error) {
    blocked = String(error).includes("失败页阻断发布");
  }
  check("failed_page_blocks_publish", blocked);
  const publication = await prisma.knowledgeGraphPublication.findUniqueOrThrow({ where: { spaceId: input.spaceId } });
  check("failed_publish_keeps_pointer", publication.activeRunId === input.baseRunId, { activeRunId: publication.activeRunId });

  const ontology = await prisma.knowledgeOntology.findUniqueOrThrow({ where: { id: run.ontologyId } });
  await prisma.knowledgeOntology.update({ where: { id: ontology.id }, data: { status: "archived" } });
  await prisma.knowledgeGraphRun.update({ where: { id: targetRunId }, data: { status: "queued", leaseToken: null, leaseUntil: null } });
  await service.process({ runId: targetRunId, attempt: 0 });
  const retried = await prisma.knowledgeGraphRun.findUniqueOrThrow({ where: { id: targetRunId } });
  check("archived_ontology_blocks_retry", retried.status === "queued", { status: retried.status });
  await prisma.knowledgeOntology.update({ where: { id: ontology.id }, data: { status: "published" } });
} finally {
  await prisma.knowledgeGraphRun.deleteMany({ where: { id: targetRunId } });
  await prisma.$disconnect();
}
const pass = checks.every((row) => row.ok);
console.log(JSON.stringify({ checks, pass }, null, 2));
if (!pass) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
