// K0 抽取修复的离线单元探针：部分结果抢救 / 采样参数透传 / 逐行放宽（不联网、不写库）。
// 运行（WSL 内，需先 pnpm --filter @kh/api build）：
//   wsl.exe -d ubuntu-fpga -- bash -c 'cd /mnt/d/Projects/Homework/knowledge-hub && node tools/probe-kg-k0.mjs'
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const apiDist = path.join(here, "..", "apps", "api", "dist");
// 被测模块经 config/env 读取配置（只做纯函数校验，不会连库），给占位值让 import 通过。
process.env.DATABASE_URL ??= "postgresql://probe:probe@127.0.0.1:5432/probe_only_no_connect";

const { salvageJsonPrefix, jsonCompletion } = require(path.join(apiDist, "knowledge", "llm-json.js"));
const { validateKnowledgeNodes } = require(path.join(apiDist, "knowledge", "knowledge-extractor.js"));

let pass = 0;
let fail = 0;
const ok = (id, extra = "") => { console.log(`PASS  ${id}${extra ? "  " + extra : ""}`); pass++; };
const no = (id, why) => { console.log(`FAIL  ${id}\n      ${why}`); fail++; };
const eq = (id, got, want) => (String(got) === String(want) ? ok(id, `=${got}`) : no(id, `期望 ${want}，实测 ${got}`));

// ---- K0-01 部分结果抢救 ----
const nodes = {
  nodes: [
    { key: "n1", name: "RGMII 接口", type: "concept", sense: "总线", description: "d", aliases: ["rgmii"], confidence: 0.9, evidence: [{ chunkId: "c1", quote: "RGMII 接口用于连接" }] },
    { key: "n2", name: "ZYNQ-7000 处理器", type: "entity", sense: "器件", description: "d", aliases: [], confidence: 0.88, evidence: [{ chunkId: "c1", quote: "ZYNQ-7000 处理器" }] },
    { key: "n3", name: "被截断的概", type: "concept", sense: "", description: "", aliases: [], confidence: 0.7, evidence: [] },
  ],
};
const full = JSON.stringify(nodes);
eq("K0-01a 完整 JSON 不误伤", salvageJsonPrefix(full).nodes.length, 3);
eq("K0-01b 截断在元素中间", salvageJsonPrefix(full.slice(0, full.indexOf('"n3"') - 1)).nodes.length, 2);
eq("K0-01c 截断在字符串内部", salvageJsonPrefix(full.slice(0, full.indexOf("被截断的概") + 3)).nodes.length, 2);
eq("K0-01d 非 JSON 文本", salvageJsonPrefix("抱歉，我需要更多信息才能回答。"), null);

// ---- K0-02 采样参数透传（假 fetch，不联网） ----
const realFetch = globalThis.fetch;
let body = null;
globalThis.fetch = async (_url, init) => {
  body = JSON.parse(init.body);
  return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: "stop", message: { content: '{"nodes":[]}' } }] }) };
};
await jsonCompletion({ url: "http://x/v1/chat/completions", model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 100, temperature: 0.3, frequencyPenalty: 0.4, reasoningEffort: "none" });
globalThis.fetch = realFetch;
eq("K0-02a temperature 透传", body.temperature, 0.3);
eq("K0-02b frequency_penalty 透传", body.frequency_penalty, 0.4);
eq("K0-02c reasoning_effort 透传", body.reasoning_effort, "none");
globalThis.fetch = async (_url, init) => {
  body = JSON.parse(init.body);
  return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }) };
};
await jsonCompletion({ url: "http://x/v1/chat/completions", model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 100 });
globalThis.fetch = realFetch;
eq("K0-02d 不传时温度仍为 0（旧行为不变）", body.temperature, 0);
eq("K0-02e 不传时不带 frequency_penalty", body.frequency_penalty, undefined);

// ---- K0-03 逐行放宽（整批抛错 → 跳过坏行 + 超限截断） ----
const chunks = [{ id: "c1", ordinal: 0, title: "t", headingPath: "", text: "RGMII 接口用于连接 ZYNQ-7000 处理器。", tokenCount: 10, anchor: {} }];
const many = { nodes: Array.from({ length: 30 }, (_, i) => ({ ...nodes.nodes[0], key: `n${i + 1}`, name: `RGMII 接口 ${i + 1}` })) };
let r;
try {
  r = validateKnowledgeNodes(many, chunks, 12);
  eq("K0-03a 超限 30 行截断到 12（旧行为整批抛错）", r.nodes.length, 12);
} catch (err) {
  no("K0-03a 超限 30 行截断到 12（旧行为整批抛错）", String(err));
}
const messy = { nodes: [{ name: "RGMII 接口", type: "concept", sense: "总线", description: "d", aliases: [], confidence: 0.9, evidence: [{ chunkId: "c1", quote: "RGMII 接口用于连接" }], 额外字段: 1 }, nodes.nodes[1]] };
try {
  r = validateKnowledgeNodes(messy, chunks, 12);
  eq("K0-03b 缺 key / 多字段的行不再连坐整批，好行照常入库", r.nodes.length, 2);
  eq("K0-03c canonical key 按入选顺序重排 + keyMap 映射原 key", `${r.nodes[0].key}/${r.keyMap.get("n2")}`, "n1/n2");
} catch (err) {
  no("K0-03b 缺 key / 多字段的行不再连坐整批，好行照常入库", String(err));
}
try {
  validateKnowledgeNodes({ nodes: [{ key: "n1", name: "系统", type: "concept", sense: "", description: "", aliases: [], confidence: 0.9, evidence: [] }] }, chunks, 12);
  no("K0-03d 无可用节点仍抛错", "未抛错");
} catch (err) {
  ok("K0-03d 无可用节点仍抛错", String(err).slice(0, 40));
}

// ---- K0-04 截断分类 + 第 2 次换采样 ----
const { KnowledgeTruncationError } = require(path.join(apiDist, "knowledge", "llm-json.js"));
const { KnowledgeExtractor } = require(path.join(apiDist, "knowledge", "knowledge-extractor.js"));
const text = "RGMII 接口用于连接 ZYNQ-7000 处理器。";
const unitChunks = [{ id: "c1", ordinal: 0, title: "t", headingPath: "", text, tokenCount: 10, anchor: {} }];
const goodNodes = JSON.stringify({
  nodes: [
    { key: "n1", name: "RGMII 接口", type: "concept", sense: "总线", description: "并行千兆以太网接口", aliases: ["rgmii"], confidence: 0.9, evidence: [{ chunkId: "c1", quote: "RGMII 接口用于连接" }] },
    { key: "n2", name: "ZYNQ-7000 处理器", type: "entity", sense: "器件", description: "双核 ARM SoC", aliases: [], confidence: 0.9, evidence: [{ chunkId: "c1", quote: "ZYNQ-7000 处理器" }] },
  ],
});
const goodRelations = JSON.stringify({
  relations: [{ srcKey: "n1", dstKey: "n2", type: "depends_on", confidence: 0.9, value: null, unit: null, condition: null, evidence: { chunkId: "c1", quote: text } }],
});
const reply = (finish, content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: finish, message: { content } }] }) });

// 4a：截断到连一个元素都没闭合 → 抛 KnowledgeTruncationError（而不是普通 Error）
globalThis.fetch = async () => reply("length", '{"nodes":[{"key":"n1","name":"R');
let truncErr = null;
try {
  await jsonCompletion({ url: "http://x/v1/chat/completions", model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 100 });
} catch (err) {
  truncErr = err;
}
globalThis.fetch = realFetch;
eq("K0-04a 不可抢救的截断抛专用类型", truncErr instanceof KnowledgeTruncationError, true);

// 4b：截断但前缀可抢救 → partial=true，已闭合节点保留
globalThis.fetch = async () => reply("length", goodNodes.slice(0, goodNodes.indexOf('"n2"') - 2));
const part = await jsonCompletion({ url: "http://x/v1/chat/completions", model: "m", messages: [{ role: "user", content: "hi" }], maxTokens: 100 });
globalThis.fetch = realFetch;
eq("K0-04b 截断前缀抢救出部分节点", part.data.nodes.length, 1);
eq("K0-04c 抢救结果标记 partial", part.partial, true);

// 4d：抽取器第 1 次截断后，第 2 次换采样（temperature 0.4）并砍半输出预算
const callBodies = [];
let callSeq = 0;
globalThis.fetch = async (_url, init) => {
  const parsed = JSON.parse(init.body);
  callBodies.push(parsed);
  callSeq++;
  if (callSeq === 1) return reply("length", '{"nodes":[{"key":"n1","name":"R');
  if (callSeq === 2) return reply("stop", goodNodes);
  return reply("stop", goodRelations);
};
const extractor = new KnowledgeExtractor({
  providerId: "p", providerName: "local", baseUrl: "http://x/v1", apiBaseUrl: "http://x/v1",
  kind: "chat", model: "m", params: { reasoning_effort: "none" }, cloud: false,
});
try {
  const out = await extractor.extract("t", unitChunks);
  eq("K0-04d 截断后重试一次即恢复", callBodies.length, 3);
  eq("K0-04e 重试改用非零温度", callBodies[1].temperature, 0.4);
  eq("K0-04f 重试砍半输出预算", callBodies[1].max_tokens, 3000);
  eq("K0-04g 首次仍按原预算/贪心", `${callBodies[0].temperature}/${callBodies[0].max_tokens}`, "0/6000");
  eq("K0-04h 重试后节点照常抽出", out.nodes.length, 2);
} catch (err) {
  no("K0-04d 截断后重试一次即恢复", String(err));
}
globalThis.fetch = realFetch;

// ---- K0-05 节点截断后改用截短输入（原样重发只会复现塌缩） ----
const manyChunks = Array.from({ length: 14 }, (_, i) => ({
  id: `c${i + 1}`, ordinal: i, title: "t", headingPath: "", text, tokenCount: 10, anchor: {},
}));
const nodeChunkCount = (b) => JSON.parse(b.messages[1].content).chunks.length;
const trimBodies = [];
let trimSeq = 0;
globalThis.fetch = async (_url, init) => {
  const parsed = JSON.parse(init.body);
  trimBodies.push(parsed);
  trimSeq++;
  return trimSeq <= 2 ? reply("length", '{"nodes":[{"key":"n1","name":"R') : reply("stop", trimSeq === 3 ? goodNodes : goodRelations);
};
try {
  const out = await extractor.extract("t", manyChunks);
  eq("K0-05a 首次按全量输入 + 6000 预算", `${nodeChunkCount(trimBodies[0])}/${trimBodies[0].max_tokens}`, "14/6000");
  eq("K0-05b 截断后改用 12 块输入重试", `${nodeChunkCount(trimBodies[2])}/${trimBodies[2].max_tokens}`, "12/4000");
  eq("K0-05c 截短输入后节点照常抽出", out.nodes.length, 2);
} catch (err) {
  no("K0-05b 截断后改用 12 块输入重试", String(err));
}
globalThis.fetch = realFetch;

// ---- K0-06 关系截断只降级关系，不牵连同页已抽到的节点 ----
globalThis.fetch = async (_url, init) => {
  const parsed = JSON.parse(init.body);
  return parsed.max_tokens === 6000 ? reply("stop", goodNodes) : reply("length", '{"relations":[{"srcKey":"n1","dst');
};
try {
  const out = await extractor.extract("t", unitChunks);
  eq("K0-06a 关系塌缩后节点仍保留", out.nodes.length, 2);
  eq("K0-06b 关系降级为空", out.relations.length, 0);
  eq("K0-06c 降级被标记（供日志观测）", out.relationsTruncated, true);
} catch (err) {
  no("K0-06a 关系塌缩后节点仍保留", String(err));
}
globalThis.fetch = realFetch;

console.log(`\nK0 单元探针：PASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
