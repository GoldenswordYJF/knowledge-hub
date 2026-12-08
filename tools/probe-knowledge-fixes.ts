import assert from "node:assert/strict";
import { codePointSlice, supportsRelationQuote, validSpan, validateKnowledgeNodes, type ExtractedKnowledgeNode, type KnowledgeChunk } from "../apps/api/src/knowledge/knowledge-extractor";
import { embedTexts } from "../packages/shared/src/index";
import { knowledgeRelationKey } from "../apps/api/src/knowledge/knowledge-keys";
import { jsonCompletion } from "../apps/api/src/knowledge/llm-json";

let passed = 0;
function test(name: string, run: () => void | Promise<void>) {
  return Promise.resolve().then(run).then(() => {
    passed++;
    console.log(`PASS  ${name}`);
  });
}

const chunk: KnowledgeChunk = {
  id: "chunk-1", ordinal: 0, title: "Zynq", headingPath: "架构", text: "🚀 Zynq-7000 使用 AXI 总线。", tokenCount: 20, anchor: {},
};
const src: ExtractedKnowledgeNode = {
  key: "n1", name: "Zynq-7000", normalizedName: "zynq-7000", type: "entity", sense: "SoC", description: "", aliases: ["Zynq"], confidence: 0.9,
  evidence: [{ chunkId: chunk.id, quote: "Zynq-7000 使用 AXI 总线。", startOffset: 2, endOffset: 22 }],
};
const dst: ExtractedKnowledgeNode = {
  key: "n2", name: "AXI 总线", normalizedName: "axi 总线", type: "component", sense: "互连", description: "", aliases: ["AXI"], confidence: 0.9,
  evidence: [{ chunkId: chunk.id, quote: "Zynq-7000 使用 AXI 总线。", startOffset: 2, endOffset: 22 }],
};

async function main() {
await test("KG-FIX-01 Unicode code point 偏移与 PostgreSQL substr 一致", () => {
  const span = validSpan({ chunkId: chunk.id, quote: "Zynq-7000 使用 AXI 总线。" }, new Map([[chunk.id, chunk]]));
  assert.deepEqual(span, { chunkId: chunk.id, quote: "Zynq-7000 使用 AXI 总线。", startOffset: 2, endOffset: 22 });
  assert.equal(codePointSlice(chunk.text, span!.startOffset, span!.endOffset), span!.quote);
});
await test("KG-FIX-02 关系 quote 必须同时支持两端、方向和关系语义", () => {
  assert.equal(supportsRelationQuote(src, dst, "uses", "Zynq-7000 使用 AXI 总线。"), true);
  assert.equal(supportsRelationQuote(src, dst, "uses", "Zynq-7000 是一种 SoC。"), false);
  assert.equal(supportsRelationQuote(src, dst, "uses", "AXI 总线被 Zynq-7000 使用。"), false);
  assert.equal(supportsRelationQuote(src, dst, "uses", "Zynq-7000 与 AXI 总线无关。"), false);
  assert.equal(supportsRelationQuote({ ...src, name: "Zynq-7000 SoC" }, { ...dst, name: "PL 数据总线" }, "uses", "Zynq-7000 通过 PL 数据总线传输数据。"), true);
  assert.equal(supportsRelationQuote({ ...src, name: "PL 时钟频率", type: "parameter" }, { ...dst, name: "100 MHz", type: "parameter" }, "has_parameter", "PL 时钟频率为 100 MHz。"), true);
});
await test("KG-FIX-03 关系键区分取值/单位/条件并规范化空白", () => {
  assert.notEqual(knowledgeRelationKey("space", "src", "dst", "uses", null, null, null), knowledgeRelationKey("space", "src", "dst", "uses", "100", "MHz", null));
  assert.notEqual(knowledgeRelationKey("space", "src", "dst", "uses", "1:2", "MHz", null), knowledgeRelationKey("space", "src", "dst", "uses", "1", "2:MHz", null));
  assert.equal(knowledgeRelationKey("space", "src", "dst", "has_parameter", " 100 ", " MHz ", " 默认 "), knowledgeRelationKey("space", "src", "dst", "has_parameter", "100", "MHz", "默认"));
});
await test("KG-FIX-03b 节点证据必须提到节点名称或别名", () => {
  const make = (quote: string) => ({ nodes: [{ key: "n1", name: "Zynq-7000", type: "entity", sense: "SoC", description: "", aliases: ["Zynq"], confidence: 0.9, evidence: [{ chunkId: chunk.id, quote }] }] });
  assert.equal(validateKnowledgeNodes(make("Zynq-7000 使用 AXI 总线。"), [chunk]).length, 1);
  const aliasChunk = { ...chunk, text: "Zynq 是一项技术。" };
  assert.equal(validateKnowledgeNodes(make("Zynq 是一项技术。"), [aliasChunk]).length, 1);
  assert.throws(() => validateKnowledgeNodes(make("AXI 总线用于互连。"), [chunk]), /没有可用证据/);
});
await test("KG-FIX-04 嵌入超时覆盖响应正文读取", async () => {
  let aborted = false;
  const fetchImpl: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
      reject(new Error("embed timeout"));
    }, { once: true });
  });
  await assert.rejects(embedTexts(["Zynq"], { baseUrl: "http://127.0.0.1:1/v1", model: "test", timeoutMs: 15, fetchImpl }), /embed timeout/);
  assert.equal(aborted, true);
});
await test("KG-FIX-05 本地模型 Markdown JSON 代码围栏可严格解析", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "stop", message: { content: '```json\n[{"srcKey":"n1"}]\n```' } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const result = await jsonCompletion({ url: "http://127.0.0.1:1", model: "test", messages: [], maxTokens: 10 });
    assert.deepEqual(result.data, [{ srcKey: "n1" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

console.log(`PASS=${passed} FAIL=0`);
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
