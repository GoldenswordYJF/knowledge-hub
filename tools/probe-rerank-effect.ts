/**
 * 验证实际 Rerank 模型效果：同一 gold query 下，比较
 *  - RRF（run，未重排）top-10 的 recall@10 / MRR
 *  - RRF + Cross-Encoder 重排（ragRetrieve）top-10 的 recall@10 / MRR
 * 使用真实服务栈（Prisma + ACL + Gateway + STS）与真实 rerank 侧车。
 * 运行：DATABASE_URL=... node_modules/.bin/tsx tools/probe-rerank-effect.ts
 */
import "reflect-metadata";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { AclService } from "../apps/api/src/pages/acl.service";
import { SettingsService } from "../apps/api/src/settings/settings.service";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { SearchService } from "../apps/api/src/search/search.service";
import type { SearchFilters, } from "../apps/api/src/search/search.service";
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

async function main() {
  const prisma = new PrismaService();
  const settings = new SettingsService(prisma);
  const acl = new AclService(prisma, settings);
  const gateway = new ModelGatewayService(prisma);
  const search = new SearchService(prisma, acl, gateway);

  const manifestPath = join(__dirname, process.env.GOLD_MANIFEST ?? "rag-gold-s0-v1.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
    cases: { id: string; kind: string; query: string; relevantPages: string[] }[];
  };
  const positive = manifest.cases.filter((c) => c.kind !== "no_answer");

  const filters: SearchFilters = { types: [], kinds: [] };
  const spaces = [spaceId];
  const rows: {
    id: string; kind: string; rrfRecall: number; rrfMrr: number; ragRecall: number; ragMrr: number;
    rerank: string; bestRerankScore?: number;
  }[] = [];

  for (const caseItem of positive) {
    const q = caseItem.query;
    // RRF 基线：run 返回页级去重排序（完整文本），取前 K
    const rrf = await (search as any).run(user, q, spaces, filters, 0, 30);
    // RRF + 重排：ragRetrieve（默认走 rerank 路由，topN=12），取前 K
    const rag = await search.ragRetrieve(user, q, { spaceIds: spaces, limit: 12 });
    rows.push({
      id: caseItem.id,
      kind: caseItem.kind,
      rrfRecall: recallAtK(rrf.items, caseItem.relevantPages, K) ?? 0,
      rrfMrr: mrr(rrf.items, caseItem.relevantPages, K),
      ragRecall: recallAtK(rag.chunks, caseItem.relevantPages, K) ?? 0,
      ragMrr: mrr(rag.chunks, caseItem.relevantPages, K),
      rerank: rag.rerank ?? "unconfigured",
      bestRerankScore: rag.signal.bestRerankScore,
    });
  }

  const n = rows.length;
  const mean = (f: (r: (typeof rows)[0]) => number) => rows.reduce((a, r) => a + f(r), 0) / n;
  const applied = rows.filter((r) => r.rerank === "applied").length;
  console.log(JSON.stringify({
    cases: n,
    rerankApplied: applied,
    rrf: { recallAt10: mean((r) => r.rrfRecall), mrr: mean((r) => r.rrfMrr) },
    rag: { recallAt10: mean((r) => r.ragRecall), mrr: mean((r) => r.ragMrr) },
    delta: {
      recallAt10: mean((r) => r.ragRecall) - mean((r) => r.rrfRecall),
      mrr: mean((r) => r.ragMrr) - mean((r) => r.rrfMrr),
    },
    rows,
  }, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
