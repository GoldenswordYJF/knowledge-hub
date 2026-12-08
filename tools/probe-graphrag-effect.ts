/**
 * 验证 GraphRAG（知识节点召回）效果：同一 gold query 下，比较
 *  - RRF 无知识召回（env.knowledge.recallEnabled=false）
 *  - RRF + 知识节点召回（env.knowledge.recallEnabled=true）
 * 记录 recall@10 / MRR / top1，以及知识召回贡献的结果数。
 * 运行：DATABASE_URL=... apps/api/node_modules/.bin/tsx tools/probe-graphrag-effect.ts
 */
import "reflect-metadata";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { AclService } from "../apps/api/src/pages/acl.service";
import { SettingsService } from "../apps/api/src/settings/settings.service";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { SearchService } from "../apps/api/src/search/search.service";
import { env } from "../apps/api/src/config/env";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const K = 10;
const spaceId = "01a1fd42-0644-729c-8214-0c413e4ceea7";
const user = {
  id: "01a1f9a1-3e35-72b1-8409-41e5886f00d3",
  email: "admin@kh.local",
  name: "Admin",
  isSystemAdmin: true,
  kind: "member",
};

function recallAtK(items: { pageId: string }[], relevant: string[], k: number) {
  const top = new Set(items.slice(0, k).map((i) => i.pageId));
  const rel = new Set(relevant);
  if (rel.size === 0) return null;
  return new Set([...rel].filter((p) => top.has(p))).size / rel.size;
}
function mrr(items: { pageId: string }[], relevant: string[], k: number) {
  const top = items.slice(0, k).map((i) => i.pageId);
  const rel = new Set(relevant);
  for (let i = 0; i < top.length; i++) if (rel.has(top[i])) return 1 / (i + 1);
  return 0;
}
function top1(items: { pageId: string }[], relevant: string[]) {
  return relevant.includes(items[0]?.pageId) ? 1 : 0;
}

async function runCase(
  search: SearchService,
  q: string,
  relevant: string[],
  filters: import("../apps/api/src/search/search.service").SearchFilters,
): Promise<{ rrfRecall: number; rrfMrr: number; rrfTop1: number; knowledgeHits: number; ms: number }> {
  const t0 = Date.now();
  const rrf = await (search as any).run(user, q, [spaceId], filters, 0, 30);
  const ms = Date.now() - t0;
  const knowledgeHits = rrf.items.filter((i) => i.badges?.includes("knowledge")).length;
  return {
    rrfRecall: recallAtK(rrf.items, relevant, K) ?? 0,
    rrfMrr: mrr(rrf.items, relevant, K),
    rrfTop1: top1(rrf.items, relevant),
    knowledgeHits,
    ms,
  };
}

async function main() {
  const prisma = new PrismaService();
  const settings = new SettingsService(prisma);
  const acl = new AclService(prisma, settings);
  const gateway = new ModelGatewayService(prisma);
  const search = new SearchService(prisma, acl, gateway);

  const manifestPath = join(__dirname, "rag-gold-s0-v1.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
    cases: { id: string; kind: string; query: string; relevantPages: string[] }[];
  };
  const positive = manifest.cases.filter((c) => c.kind !== "no_answer");

  const filters = { types: [], kinds: [] };
  // 基线：STS 已确认为有效召回路，保持开启，只比较知识召回的边际贡献。
  env.sts.enabled = true;

  const measure = async (label: string): Promise<{ recallAt10: number; mrr: number; top1: number; knowledgeHits: number; p50: number; p95: number }> => {
    const rows = [];
    for (const c of positive) {
      const r = await runCase(search, c.query, c.relevantPages, filters);
      rows.push({ id: c.id, kind: c.kind, ...r });
    }
    const n = rows.length;
    const mean = (f: (r: (typeof rows)[0]) => number) => rows.reduce((a, r) => a + f(r), 0) / n;
    const msSort = [...rows.map((r) => r.ms)].sort((a, b) => a - b);
    const p = (pct: number) => msSort[Math.max(0, Math.min(msSort.length - 1, Math.ceil(n * pct) - 1))];
    return {
      recallAt10: mean((r) => r.rrfRecall),
      mrr: mean((r) => r.rrfMrr),
      top1: mean((r) => r.rrfTop1),
      knowledgeHits: rows.reduce((a, r) => a + r.knowledgeHits, 0),
      p50: p(0.5),
      p95: p(0.95),
      rows,
    };
  };

  // 先测量无知识召回（基线），再测量有知识召回。
  env.knowledge.recallEnabled = false;
  const off = await measure("off");
  env.knowledge.recallEnabled = true;
  const on = await measure("on");

  console.log(JSON.stringify({
    cases: positive.length,
    off: { recallAt10: off.recallAt10, mrr: off.mrr, top1: off.top1, p50: off.p50, p95: off.p95 },
    on: { recallAt10: on.recallAt10, mrr: on.mrr, top1: on.top1, p50: on.p50, p95: on.p95, knowledgeHits: on.knowledgeHits },
    delta: {
      recallAt10: on.recallAt10 - off.recallAt10,
      mrr: on.mrr - off.mrr,
      top1: on.top1 - off.top1,
    },
    rows: on.rows,
  }, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
