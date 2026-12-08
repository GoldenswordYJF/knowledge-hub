import assert from "node:assert/strict";
import { embedTexts, rerankTexts } from "@kh/shared";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { GateError } from "../apps/api/src/model/gate-error";
import { env } from "../apps/api/src/config/env";
import { SearchService } from "../apps/api/src/search/search.service";
import { ApprovalsService } from "../apps/api/src/approvals/approvals.service";
async function main() {
const checks: string[] = [];
const ok = (name: string) => checks.push(name);
const cfg = { baseUrl: "http://rerank.local/v1/", model: "test-rerank", topN: 2 };

let request: any;
const success = await rerankTexts("问题", ["甲", "乙", "丙"], {
  ...cfg,
  fetchImpl: async (_url, init) => {
    request = { url: _url, body: JSON.parse(String(init?.body)), headers: init?.headers };
    return Response.json({ results: [{ index: 2, relevance_score: 0.2 }, { index: 0, relevance_score: 0.9 }] });
  },
});
assert.equal(request.url, "http://rerank.local/v1/rerank");
assert.deepEqual(request.body, { model: "test-rerank", query: "问题", documents: ["甲", "乙", "丙"], top_n: 2 });
assert.deepEqual(success, [{ index: 0, score: 0.9 }, { index: 2, score: 0.2 }]);
ok("R-638 rerank_request_and_order");

for (const [name, results] of [
  ["duplicate", [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 0.5 }]],
  ["range", [{ index: 3, relevance_score: 1 }, { index: 0, relevance_score: 0.5 }]],
  ["missing", [{ index: 0, relevance_score: 1 }]],
  ["nonfinite", [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: NaN }]],
] as const) {
  await assert.rejects(() => rerankTexts("q", ["a", "b", "c"], {
    ...cfg,
    fetchImpl: async () => Response.json({ results }),
  }));
  ok(`R-639 rerank_reject_${name}`);
}
await assert.rejects(
  () => rerankTexts("q", ["a"], { ...cfg, topN: 1, fetchImpl: async () => new Response("down", { status: 503 }) }),
  /rerank HTTP 503/,
);
ok("R-640 rerank_http_failure");
await assert.rejects(
  () => rerankTexts("q", ["a"], {
    ...cfg,
    topN: 1,
    timeoutMs: 10,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
  }),
  (error: any) => error?.name === "TimeoutError",
);
ok("R-641 rerank_timeout");
const embedStarted = Date.now();
let embedCalls = 0;
await assert.rejects(() => embedTexts(["q"], {
  baseUrl: "http://primary.local/v1",
  fallbackBaseUrl: "http://fallback.local/v1",
  model: "m",
  timeoutMs: 80,
  fetchImpl: async (_url, init) => {
    embedCalls += 1;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  },
}), (error: any) => error?.name === "TimeoutError");
// 共享截止期的保证是总耗时不翻倍（新预算回归 ≈160ms 会被 150ms 界捕获）；
// Node 定时器可提前 ~1ms 触发，fallback 可能以 ~1ms 剩余预算被调一次，故计数允许 1 或 2
assert.ok(Date.now() - embedStarted < 150);
assert.ok(embedCalls >= 1 && embedCalls <= 2, `embedCalls=${embedCalls}`);
ok("R-652 embed_primary_fallback_shared_deadline");

function gateway(route: any, approvals: any[] = []) {
  const prisma = {
    modelRoute: { findUnique: async () => route },
    approval: { findMany: async () => approvals },
  };
  return new ModelGatewayService(prisma as any);
}
const provider = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "cloud-rerank",
  kind: "rerank",
  enabled: true,
  baseUrl: "https://rerank.example/v1",
  discovered: { cloud: true },
};
const route = { provider, model: "rerank-model", params: {} };
await assert.rejects(() => gateway(route).resolve("global", "", "rerank", { spaceIds: ["space-a"] }), (error: any) => error instanceof GateError && error.code === "CLOUD_MODEL_UNAPPROVED");
ok("R-642 cloud_rerank_requires_approval");
const payload = { providerId: provider.id, model: "rerank-model", purposes: ["rerank"] };
const approvals = ["space-a", "space-b"].map((targetId) => ({ targetId, payload, expiresAt: null }));
await gateway(route, approvals.slice(0, 1)).resolve("global", "", "rerank", { spaceIds: ["space-a"] });
ok("R-643 cloud_rerank_single_space_allowed");
await assert.rejects(() => gateway(route, approvals.slice(0, 1)).resolve("global", "", "rerank", { spaceIds: ["space-a", "space-b"] }), (error: any) => error instanceof GateError && error.code === "CLOUD_MODEL_UNAPPROVED");
ok("R-644 cloud_rerank_every_space_required");
await gateway(route, approvals).resolve("global", "", "rerank", { spaceIds: ["space-a", "space-b"] });
ok("R-645 cloud_rerank_all_spaces_allowed");
await assert.rejects(() => gateway({ ...route, provider: { ...provider, kind: "chat" } }).resolve("global", "", "rerank", { spaceIds: ["space-a"] }), (error: any) => error instanceof GateError && error.code === "MODEL_ROUTE_UNSET");
ok("R-646 rerank_provider_kind_guard");
assert.equal(env.rag.rerankTopN, 12);
ok("R-647 rerank_default_top12");

const chunks = Array.from({ length: 20 }, (_, page) => [0, 1].map((ordinal) => ({
  chunkId: `chunk-${page}-${ordinal}`,
  pageId: `page-${page}`,
  spaceId: "space-a",
  title: `标题${page}`,
  type: "md",
  text: `正文${page}-${ordinal}`,
  snippet: "",
  anchor: {},
  ordinal,
  indexVersion: 1,
  score: 100 - page * 2 - ordinal,
  badges: [],
  overlap: 0,
  denseSim: page === 19 ? 0.99 : 0.4,
  updatedAt: new Date(0),
  createdAt: new Date(0),
}))).flat();
const acl = { visibleSpaceIds: async () => ["space-a"] };
const makeSearch = (resolve: any) => {
  const service = new SearchService({} as any, acl as any, { resolve } as any);
  (service as any).run = async () => ({ items: chunks, fusionSize: 20, denseHits: 0, refetched: false, bestDenseSim: 0.4, strictSparseHits: 0 });
  return service;
};
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.documents.length, 30);
    const firstPageIds = body.documents.map((_: string, index: number) => index);
    assert.deepEqual(firstPageIds.slice(0, 20), Array.from({ length: 20 }, (_, i) => i));
    return Response.json({ results: firstPageIds.slice(0, 12).reverse().map((index) => ({ index, relevance_score: index / 100 })) });
  };
  const applied = await makeSearch(async () => ({ apiBaseUrl: "http://rerank.local/v1", model: "m", apiKey: undefined })).ragRetrieve({} as any, "测试问题");
  assert.equal(applied.rerank, "applied");
  assert.equal(applied.chunks.length, 12);
  assert.equal(new Set(applied.chunks.map((c) => c.pageId)).size, 12);
  assert.equal(applied.chunks[0]?.pageId, "page-11");
  assert.equal(applied.signal.bestRerankScore, 0.11);
  assert.equal(applied.signal.bestDenseSim, 0.4);
  ok("R-648 rag_rerank_top12_page_diverse");
} finally {
  globalThis.fetch = originalFetch;
}
const fallback = await makeSearch(async () => { throw Object.assign(new Error("unset"), { code: "MODEL_ROUTE_UNSET" }); }).ragRetrieve({} as any, "测试问题", { limit: 8 });
assert.equal(fallback.rerank, "unconfigured");
assert.equal(fallback.chunks.length, 8);
assert.deepEqual(fallback.chunks.map((c) => c.chunkId), chunks.slice(0, 8).map((c) => c.chunkId));
ok("R-649 rag_unconfigured_preserves_rrf_limit");
const failedService = makeSearch(async () => ({ apiBaseUrl: "http://rerank.local/v1", model: "m" }));
(failedService as any).run = async () => ({ items: chunks, fusionSize: 20, denseHits: 0, refetched: false, bestDenseSim: null, strictSparseHits: 0, degraded: "embedding_unavailable" });
globalThis.fetch = async () => new Response("down", { status: 503 });
try {
  const failed = await failedService.ragRetrieve({} as any, "测试问题", { limit: 8 });
  assert.equal(failed.rerank, "failed");
  assert.equal(failed.degraded, "embedding_unavailable");
  assert.equal(failed.chunks.length, 8);
  ok("R-650 rag_rerank_failure_preserves_embedding_degraded");
} finally {
  globalThis.fetch = originalFetch;
}

for (const [method, from] of [["approve", "pending"], ["cancel", "pending"], ["revoke", "approved"]] as const) {
  let condition: any;
  const row = {
    id: "approval-1", status: from, updatedAt: new Date(1), expiresAt: null,
    requestedBy: "user-1", decidedBy: null, targetId: "space-a", targetType: "space",
    payload: { providerId: provider.id, model: "m", purposes: ["rerank"] }, comment: null,
  };
  const service = new ApprovalsService({
    approval: { updateMany: async (args: any) => { condition = args.where; return { count: 0 }; } },
  } as any, { notify: async () => undefined } as any);
  (service as any).findVisible = async () => row;
  (service as any).get = async () => row;
  const user = { id: method === "cancel" ? "user-1" : "admin-1", isSystemAdmin: true, name: "admin" } as any;
  await assert.rejects(() => (service as any)[method](user, row.id, "test"), /状态已变更/);
  assert.equal(condition.status, from);
  assert.equal(condition.updatedAt.getTime(), 1);
  ok(`R-651 approval_${method}_conditional_update`);
}

console.log(JSON.stringify({ passed: checks.length, total: checks.length, checks }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
