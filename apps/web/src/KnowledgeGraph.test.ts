import assert from "node:assert/strict";
import test from "node:test";
import type { KnowledgeEdge, KnowledgeGraphPayload } from "./api";
import { edgesBetweenNodes, forceNodeLayout, graphDetailKey, graphFilterKey, isCurrentDetail, markdownEvidenceSelection, markdownVisibleText, mergeById, preservedNodeCount, radialNodeLayout, radialViewScale, readEvidenceTarget, evidenceTargetSearch, SerialPagination } from "./KnowledgeGraph.utils";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./components/Markdown";

const node = (id: string) => ({ id, type: "concept", name: id, normalizedName: id, sense: "", pageCount: 1, confidence: 1, definition: "", reviewStatus: "confirmed" as const });
const edge = (key: string, src: string, dst: string): KnowledgeEdge => ({
  key, src: { id: src, name: src, type: "concept" }, dst: { id: dst, name: dst, type: "concept" }, type: "uses",
  confidence: 1, value: null, unit: null, condition: null, directed: true,
  evidence: { pageId: "p", pageTitle: "p", chunkId: "c", chunkOrdinal: 0, pageRevision: 1, indexVersion: 1, startOffset: 0, endOffset: 1, quote: "q", anchor: {} }, reviewStatus: "confirmed",
});

test("节点页与自动补边串行，重置后旧 finally 不会解锁新任务", async () => {
  const lock = new SerialPagination();
  let releaseNodes!: () => void;
  const nodes = lock.run(() => new Promise<void>((resolve) => { releaseNodes = resolve; }));
  assert.equal(await lock.run(async () => "edge"), null);
  assert.equal(lock.busy, true);
  lock.reset();
  assert.equal(await lock.run(async () => "new-edge"), "new-edge");
  releaseNodes();
  await nodes;
  assert.equal(lock.busy, false);
});

test("等待分页锁空闲后再补边，不会丢失节点页渲染后的点击", async () => {
  const lock = new SerialPagination();
  let releaseNodes!: () => void;
  const nodes = lock.run(() => new Promise<void>((resolve) => { releaseNodes = resolve; }));
  const edges = lock.waitForIdle().then(() => lock.run(async () => "edge"));
  assert.equal(lock.busy, true);
  releaseNodes();
  await nodes;
  assert.equal(await edges, "edge");
  assert.equal(lock.busy, false);
});

test("125 个同页知识点径向布局保持最小圆心间距并按筛选子集重排", () => {
  const nodes = Array.from({ length: 125 }, (_, i) => ({ id: `n-${String(i).padStart(3, "0")}`, pageCount: 1 }));
  const full = radialNodeLayout(nodes);
  const points = [...full.values()];
  let minimum = Number.POSITIVE_INFINITY;
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      minimum = Math.min(minimum, Math.hypot(points[i]!.x - points[j]!.x, points[i]!.y - points[j]!.y));
    }
  }
  assert.ok(minimum >= 43, `minimum=${minimum}`);
  const filtered = radialNodeLayout(nodes.filter((_, i) => i % 3 === 0));
  assert.equal(filtered.size, 42);
  assert.notDeepEqual(filtered.get("n-000"), full.get("n-000"));
  assert.ok(radialViewScale(full, 1440, 700) < 1);
});

test("力导向布局由关系驱动、确定且不移动固定节点", () => {
  const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n-${i}`, pageCount: 1 + (i % 4) }));
  const links = nodes.slice(0, -1).map((node, i) => ({ src: node, dst: nodes[i + 1]! }));
  const first = forceNodeLayout(nodes, links);
  const second = forceNodeLayout(nodes, links);
  assert.deepEqual(first, second);
  const fixed = [{ id: "n-0", x: 120, y: -80 }];
  const pinned = forceNodeLayout(nodes, links, fixed);
  assert.deepEqual(pinned.get("n-0"), fixed[0]);
  const mean = [...first.values()].reduce((sum, point) => sum + point.x, 0) / first.size;
  assert.ok(Math.abs(mean) < 1e-6, `mean=${mean}`);
});

test("边页重叠去重，追加节点后只展示两端均已加载的边", () => {
  const first = [edge("a", "n1", "n2"), edge("b", "n2", "n3")];
  const second = [edge("b", "n2", "n3"), edge("c", "n3", "n4")];
  const all = mergeById(first, second, (item) => item.key);
  const payload = { nodes: [node("n1"), node("n2"), node("n3")], edges: all } as KnowledgeGraphPayload;
  assert.deepEqual(edgesBetweenNodes(payload.nodes, payload.edges).map((item) => item.key), ["a", "b"]);
  payload.nodes.push(node("n4"));
  assert.deepEqual(edgesBetweenNodes(payload.nodes, payload.edges).map((item) => item.key), ["a", "b", "c"]);
});

test("详情同时绑定发布版本与节点 id，防止切换后复用证据", () => {
  assert.equal(graphDetailKey("run-1", "node-1"), "run-1:node-1");
  assert.notEqual(graphDetailKey("run-1", "node-1"), graphDetailKey("run-2", "node-1"));
  assert.equal(isCurrentDetail("run-1", "node-1", "run-1", "node-1"), true);
  assert.equal(isCurrentDetail("run-1", "node-1", "run-2", "node-1"), false);
  assert.equal(isCurrentDetail("run-1", "node-1", "run-1", "node-2"), false);
  assert.equal(isCurrentDetail(null, "node-1", null, "node-1"), false);
});

test("证据锚点、chunkId 与 chunkOrdinal 可无损经过阅读页查询参数", () => {
  const target = { chunkId: "chunk-1", anchor: { pageNo: 7, paragraphIndex: 2 }, quote: "证据片段", startOffset: 3, endOffset: 7, pageRevision: 4, indexVersion: 2 };
  assert.deepEqual(readEvidenceTarget(evidenceTargetSearch(target)), target);
  assert.deepEqual(readEvidenceTarget(evidenceTargetSearch({ ...target, chunkOrdinal: 3 })), { ...target, chunkOrdinal: 3 });
  assert.equal(readEvidenceTarget(`${evidenceTargetSearch(target)}&chunkOrdinal=-1`), null);
  assert.equal(readEvidenceTarget("?quote=bad"), null);
});

test("构建轮询按最新筛选保留已加载节点数量", () => {
  const currentFilter = { spaceId: "space-1", types: "concept", relationTypes: "" };
  const key = graphFilterKey(currentFilter);
  assert.equal(preservedNodeCount(key, currentFilter, { nodes: Array(125).fill(node("n")) }), 125);
  assert.equal(preservedNodeCount(key, { ...currentFilter, types: "" }, { nodes: Array(125).fill(node("n")) }), 0);
  assert.equal(preservedNodeCount(key, currentFilter, null), 0);
});

test("Markdown 证据映射到渲染文本并保留重复片段顺序", () => {
  const markdown = "# Title\n- **Alpha**\n- [Alpha](/docs)\n\n| **Gamma** | Delta |\n| --- | --- |\n| Gamma | Delta |";
  assert.equal(markdownVisibleText(markdown), "Title Alpha Alpha Gamma Delta Gamma Delta");
  const first = { chunkId: "c1", anchor: { startLine: 2, endLine: 2 }, quote: "- **Alpha**", startOffset: 0, endOffset: 11 };
  const second = { chunkId: "c2", anchor: { startLine: 3, endLine: 3 }, quote: "- [Alpha](/docs)", startOffset: 0, endOffset: 16 };
  const table = { chunkId: "c3", anchor: { startLine: 5, endLine: 5 }, quote: "| **Gamma** | Delta |", startOffset: 0, endOffset: 21 };
  assert.deepEqual(markdownEvidenceSelection(markdown, first), { quote: "Alpha", occurrence: 0 });
  assert.deepEqual(markdownEvidenceSelection(markdown, second), { quote: "Alpha", occurrence: 1 });
  assert.deepEqual(markdownEvidenceSelection(markdown, table), { quote: "Gamma Delta", occurrence: 0 });
});

test("代码围栏与引用块循环终止，围栏后的证据仍可定位", () => {
  for (const markdown of ["```ts\nconst x = 1;", "```ts\nconst x = 1;\n```\n**After**", "> **Quoted**\n> next\n\n**After**"]) {
    const quote = markdown.includes("Quoted") ? "**Quoted**" : markdown.endsWith("**After**") ? "**After**" : "const x = 1;";
    const startOffset = markdown.indexOf(quote);
    const result = markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote, startOffset, endOffset: startOffset + quote.length });
    assert.ok(result.quote.length > 0);
  }
});

test("表格跨单元格证据按渲染后的单元格文本定位", () => {
  const markdown = "| Name | Value |\n| --- | --- |\n| **Gamma** | Delta |";
  const quote = "**Gamma** | Delta";
  const startOffset = markdown.indexOf(quote);
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote, startOffset, endOffset: startOffset + quote.length }), { quote: "Gamma Delta", occurrence: 0 });
});

test("表格超列在渲染器与证据映射中保留，跨超列片段可定位", () => {
  const markdown = "| A | B |\n| --- | --- |\n| x | y | z |";
  const html = renderToStaticMarkup(createElement(Markdown, { text: markdown }));
  assert.equal((html.match(/<th[ >]/g) ?? []).length, 3);
  assert.equal((html.match(/<td[ >]/g) ?? []).length, 3);
  assert.ok(html.includes(">z</span></td>"));
  assert.equal(markdownVisibleText(markdown), "A B x y z");
  const quote = "y | z";
  const startOffset = markdown.indexOf(quote);
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote, startOffset, endOffset: startOffset + quote.length }), { quote: "y z", occurrence: 0 });
});

test("纯图片证据映射到 alt 并按出现顺序定位", () => {
  const markdown = "![Diagram](https://example.test/a.png)\n\nText\n\n![Diagram](https://example.test/b.png)";
  const quote = "![Diagram](https://example.test/b.png)";
  const startOffset = markdown.lastIndexOf(quote);
  const target = { chunkId: "c2", anchor: {}, quote, startOffset, endOffset: startOffset + quote.length };
  assert.deepEqual(markdownEvidenceSelection(markdown, target), { quote: "Diagram", occurrence: 1, imageAlt: "Diagram" });
  const html = renderToStaticMarkup(createElement(Markdown, { text: markdown }));
  assert.equal((html.match(/alt="Diagram"/g) ?? []).length, 2);
});

test("新增节点避开已有固定坐标且不移动旧节点", () => {
  const initial = Array.from({ length: 8 }, (_, i) => ({ id: `n-${i}`, pageCount: 1 }));
  const before = radialNodeLayout(initial);
  const fixed = [...before.values()];
  const nodes = [...initial, { id: "new", pageCount: 1 }];
  const after = radialNodeLayout(nodes, fixed);
  for (const point of fixed) assert.deepEqual(after.get(point.id), before.get(point.id));
  for (const point of fixed) assert.ok(Math.hypot(after.get("new")!.x - point.x, after.get("new")!.y - point.y) >= 43);
});

test("千节点追加只松弛新增节点，避免全量固定点扫描", () => {
  const fixed = Array.from({ length: 1000 }, (_, i) => ({ id: `old-${i}`, x: (i % 32) * 44, y: Math.floor(i / 32) * 44 }));
  const started = performance.now();
  const layout = radialNodeLayout([{ id: "new", pageCount: 1 }, ...fixed.map((point) => ({ id: point.id, pageCount: 1 }))], fixed);
  const elapsed = performance.now() - started;
  assert.equal(layout.size, 1001);
  for (const point of fixed) assert.deepEqual(layout.get(point.id), point);
  assert.ok(elapsed < 500, `elapsed=${elapsed.toFixed(1)}ms`);
});

test("代码证据保留代码中的 Markdown 字符，引用块不跳过后续普通行", () => {
  const markdown = "```txt\nconst x = \"**bold**\";\n```\n> **Quoted**\nAfter";
  const code = "const x = \"**bold**\";";
  const after = "After";
  const codeOffset = markdown.indexOf(code);
  const afterOffset = markdown.indexOf(after);
  assert.equal(markdownVisibleText(markdown), 'const x = "**bold**"; Quoted After');
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote: code, startOffset: codeOffset, endOffset: codeOffset + code.length }), { quote: code, occurrence: 0 });
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote: after, startOffset: afterOffset, endOffset: afterOffset + after.length }), { quote: after, occurrence: 0 });
});

test("连续表格后续数据行保留跨格文本与重复顺序", () => {
  const markdown = "| Name | Value |\n| --- | --- |\n| **Gamma** | Delta |\n| **Gamma** | Delta |";
  const quote = "**Gamma** | Delta";
  const startOffset = markdown.lastIndexOf(quote);
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c", anchor: {}, quote, startOffset, endOffset: startOffset + quote.length }), { quote: "Gamma Delta", occurrence: 1 });
});

test("超长段拆出的重复证据按 chunkOrdinal 定位到后续片段", () => {
  const paragraph = `${"填充 ".repeat(150)}**Same** marker ${"填充 ".repeat(150)}**Same** marker`;
  const markdown = `# Title\n${paragraph}`;
  const chunks = [
    { text: paragraph.slice(0, paragraph.indexOf("**Same**") + "**Same**".length) },
    { text: paragraph.slice(paragraph.indexOf("**Same**") + "**Same**".length + " marker ".length) },
  ];
  assert.ok(chunks[0]!.text.includes("**Same**") && chunks[1]!.text.includes("**Same**"));
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c0", chunkOrdinal: 0, anchor: {}, quote: "**Same**", startOffset: 0, endOffset: 8 }, chunks), { quote: "Same", occurrence: 0 });
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c1", chunkOrdinal: 1, anchor: {}, quote: "**Same**", startOffset: chunks[1]!.text.indexOf("**Same**"), endOffset: chunks[1]!.text.indexOf("**Same**") + 8 }, chunks), { quote: "Same", occurrence: 1 });
});

test("行内代码保留 Markdown 字符，围栏内表格分隔线不参与普通行解析", () => {
  const markdown = "Literal: `**bold** [link](url)`\n\n```txt\n| code | value |\n| --- | --- |\n| keep | raw |\n```\n\nAfter";
  const inline = "`**bold** [link](url)`";
  const code = "| keep | raw |";
  const after = "After";
  assert.equal(markdownVisibleText(markdown), "Literal: **bold** [link](url) | code | value | | --- | --- | | keep | raw | After");
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c1", anchor: {}, quote: inline, startOffset: markdown.indexOf(inline), endOffset: markdown.indexOf(inline) + inline.length }), { quote: "**bold** [link](url)", occurrence: 0 });
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c2", anchor: {}, quote: code, startOffset: markdown.indexOf(code), endOffset: markdown.indexOf(code) + code.length }), { quote: code, occurrence: 0 });
  assert.deepEqual(markdownEvidenceSelection(markdown, { chunkId: "c3", anchor: {}, quote: after, startOffset: markdown.indexOf(after), endOffset: markdown.indexOf(after) + after.length }), { quote: after, occurrence: 0 });
});
