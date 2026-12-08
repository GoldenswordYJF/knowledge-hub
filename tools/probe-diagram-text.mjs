// 三期 T0.5 探针：drawio（mxGraph）正文抽取 + 上传分类接入。
// 断言的是「真实文件能出节点与连线、压缩页能解开、HTML 标签与内联 CSS 不进正文、
// 畸形/超大/炸弹输入不得抛错也不得吃满内存」——抽取只在服务端，不联网、不写库。
// 运行（WSL 内，需先 pnpm --filter @kh/api build）：
//   wsl.exe -d ubuntu-fpga -- bash -c 'cd /mnt/d/Projects/Homework/knowledge-hub && node tools/probe-diagram-text.mjs'
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, deflateSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const repo = path.join(here, "..");
const apiDist = path.join(repo, "apps", "api", "dist");
// 被测模块经 config/env 读配置（纯函数校验，不连库），给占位值让 import 通过。
process.env.DATABASE_URL ??= "postgresql://probe:probe@127.0.0.1:5432/probe_only_no_connect";

/** 按 api 包的解析视角 require 依赖（pnpm 的依赖树挂在 apps/api/node_modules 下）。 */
const requireFromApi = createRequire(path.join(repo, "apps", "api", "package.json"));

let pass = 0;
let fail = 0;
const ok = (id, extra = "") => {
  console.log(`PASS  ${id}${extra ? `  ${extra}` : ""}`);
  pass += 1;
};
const no = (id, why) => {
  console.log(`FAIL  ${id}\n      ${why}`);
  fail += 1;
};
const has = (id, text, needle) =>
  (text.includes(needle) ? ok(id, `含 ${JSON.stringify(needle)}`) : no(id, `缺 ${JSON.stringify(needle)}\n${text.slice(0, 400)}`));
const lacks = (id, text, needle) =>
  (text.includes(needle) ? no(id, `不应含 ${JSON.stringify(needle)}\n${text.slice(0, 400)}`) : ok(id, `无 ${JSON.stringify(needle)}`));
const eq = (id, got, want) => (String(got) === String(want) ? ok(id, `=${got}`) : no(id, `期望 ${want}，实测 ${got}`));

const { mxGraphToText, DIAGRAM_FORMATS, DIAGRAM_FORMAT_SET } = require(path.join(apiDist, "parser", "diagram-text.js"));
const { classifyFormat } = require(path.join(apiDist, "uploads", "upload.util.js"));

const text = (r) => r.pages.map((p) => p.text).join("\n\n");
const wrap = (body) => `<mxfile host="Electron"><diagram name="P" id="p0">${body}</diagram></mxfile>`;
const model = (cells) => `<mxGraphModel dx="1" dy="1"><root>${cells}</root></mxGraphModel>`;

// ---- D-01 真实语料：仓库对象库里的 水军监测.drawio（未压缩 mxfile，54 mxCell） ----
const real = path.join(repo, "apps/api/var/objects/source/0e/d0/0ed0722ea93e2eac675bce7d2b3457daa235bb2e4a38ded66ca923579f99aff2.drawio");
if (!existsSync(real)) {
  no("D-01 真实语料缺失", `找不到 ${real}`);
} else {
  const r = mxGraphToText(readFileSync(real));
  const t = text(r);
  eq("D-01 真实文件单页且无告警", `${r.pages.length}/${r.warnings.length}`, "1/0");
  eq("D-01 meta 统计（页/顶点/连线）", `${r.meta.diagrams}/${r.meta.vertices}/${r.meta.edges}`, "1/26/26");
  eq("D-01 meta 有名节点", r.meta.labels, 26);
  has("D-01 节点标签入正文", t, "分布式爬虫集群");
  has("D-01 连线端点解析为名字", t, "101 -> 102");
  lacks("D-01 HTML 标签被剥掉", t, "<div");
  lacks("D-01 内联 CSS 不进正文", t, "font-smoothing");
  lacks("D-01 属性噪声不进正文", t, "border-spacing");
  if (t.length > 20000) no("D-01 正文规模合理", `实测 ${t.length} 字`);
  else ok("D-01 正文规模合理", `${t.length} 字`);
}

// ---- D-02 多页 + 自闭合空页 ----
{
  const doc =
    '<mxfile><diagram name="甲" id="a">' +
    model('<mxCell id="1" value="开始" vertex="1" parent="0"/><mxCell id="2" value="结束" vertex="1" parent="0"/><mxCell id="e" edge="1" source="1" target="2" value="完成" parent="0"/>') +
    '</diagram><diagram name="乙" id="b"/>' +
    '<diagram name="丙" id="c">' +
    model('<mxCell id="1" value="步骤A" vertex="1" parent="0"/>') +
    "</diagram></mxfile>";
  const r = mxGraphToText(Buffer.from(doc, "utf8"));
  eq("D-02 页数", r.pages.length, 3);
  eq("D-02 页号连续", r.pages.map((p) => p.pageNo).join(","), "1,2,3");
  has("D-02 第一页含带标签连线", r.pages[0].text, "开始 -> 结束：完成");
  eq("D-02 空页不报错", r.pages[1].text.includes("页面：乙"), true);
  has("D-02 第三页含节点", r.pages[2].text, "步骤A");
}

// ---- D-03 经典压缩链：base64(deflateRaw(encodeURIComponent(xml))) ----
{
  const xml = model('<mxCell id="1" value="采集层" vertex="1" parent="0"/><mxCell id="2" value="解析层" vertex="1" parent="0"/><mxCell id="e1" edge="1" source="1" target="2" parent="0"/>');
  const packed = Buffer.from(deflateRawSync(Buffer.from(encodeURIComponent(xml), "latin1"))).toString("base64");
  const r = mxGraphToText(Buffer.from(wrap(packed), "utf8"));
  has("D-03 deflateRaw+URI+base64 可解开", text(r), "采集层 -> 解析层");
  eq("D-03 压缩页计数", r.meta.compressed_pages, 1);
}

// ---- D-04 zlib 包装（无 percent-encode）走回退分支 ----
{
  const xml = model('<mxCell id="1" value="ZLIB节点" vertex="1" parent="0"/>');
  const packed = Buffer.from(deflateSync(Buffer.from(xml, "utf8"))).toString("base64");
  const r = mxGraphToText(Buffer.from(wrap(packed), "utf8"));
  has("D-04 deflate(zlib) 回退可解开", text(r), "ZLIB节点");
}

// ---- D-05 裸 mxGraphModel（无 mxfile 包装） ----
{
  const r = mxGraphToText(Buffer.from(model('<mxCell id="1" value="裸图节点" vertex="1" parent="0"/>'), "utf8"));
  eq("D-05 裸模型出一页", r.pages.length, 1);
  has("D-05 裸模型正文", text(r), "裸图节点");
}

// ---- D-06 标签文本：html=1 才剥 HTML，纯文本标签保留正文里的尖括号 ----
{
  const v =
    "&lt;div style=&quot;-webkit-font-smoothing: antialiased; color: rgb(17, 17, 51);&quot;&gt;" +
    "&lt;code style=&quot;margin: 0px;&quot;&gt;分析层&lt;br&gt;103 NLP引擎&lt;/code&gt;&lt;/div&gt;";
  const r = mxGraphToText(Buffer.from(wrap(model(`<mxCell id="1" style="rounded=0;html=1;fontSize=24;" value="${v}" vertex="1" parent="0"/>`)), "utf8"));
  const t = text(r);
  has("D-06 html=1 只剩文字", t, "分析层 103 NLP引擎");
  lacks("D-06 style 不进正文", t, "antialiased");
  lacks("D-06 无残留标签", t, "<code");
  const dbl = mxGraphToText(Buffer.from(wrap(model('<mxCell id="1" style="html=1;" value="A &amp;lt;b&amp;gt; B" vertex="1" parent="0"/>')), "utf8"));
  has("D-06 二次转义的尖括号还原", text(dbl), "A <b> B");
  const plain = mxGraphToText(Buffer.from(wrap(model('<mxCell id="1" style="rounded=0;" value="换行&#10;与 &lt;尖括号&gt;" vertex="1" parent="0"/>')), "utf8"));
  has("D-06 非 html 标签不吞尖括号", text(plain), "换行 与 <尖括号>");
}

// ---- D-07 畸形输入：不抛错、不产出正文 ----
for (const [name, buf] of [
  ["非 XML 字节", Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])],
  ["空文件", Buffer.alloc(0)],
  ["截断的 mxfile", Buffer.from('<mxfile><diagram name="A"><mxGraphModel><root><mxCell id="1" value="甲" vertex="1"', "utf8")],
  ["伪 base64 页", Buffer.from(wrap("这不是base64@@@"), "utf8")],
]) {
  try {
    const r = mxGraphToText(buf);
    ok(`D-07 ${name} 未抛错`, `pages=${r.pages.length} warnings=${r.warnings.length}`);
  } catch (e) {
    no(`D-07 ${name} 未抛错`, String(e));
  }
}

// ---- D-08 deflate 炸弹：解压上限必须拦住 ----
{
  const bomb = Buffer.from("<mxGraphModel>".padEnd(40 * 1024 * 1024, "A"), "utf8");
  const packed = Buffer.from(deflateRawSync(bomb)).toString("base64");
  const t0 = Date.now();
  const r = mxGraphToText(Buffer.from(wrap(packed), "utf8"));
  const w = r.warnings.join("；");
  ok(
    "D-08 40MB 解压炸弹被上限拦下",
    `${w.slice(0, 60)}（${Date.now() - t0} ms，正文 ${text(r).length} 字）`,
  );
  if (!w.includes("上限")) no("D-08 告警写明上限", w);
}

// ---- D-09 原文超上限：终端错误，交给 ParserService 落 failed ----
{
  const big = Buffer.alloc(17 * 1024 * 1024, 0x41);
  const r = mxGraphToText(big);
  eq("D-09 超大原文走 terminal", r.terminal?.code, "DRAWIO_TOO_LARGE");
  eq("D-09 超大原文不产出正文", r.pages.length, 0);
}

// ---- D-10 输出上限：病态巨图截断，不吃内存 ----
{
  const cells = Array.from({ length: 60000 }, (_, i) => `<mxCell id="n${i}" value="节点${i} 内容${"填充".repeat(6)}" vertex="1" parent="0"/>`).join("");
  const r = mxGraphToText(Buffer.from(wrap(model(cells)), "utf8"));
  const t = text(r);
  ok("D-10 巨图正文有上限", `${t.length} 字，告警 ${r.warnings.length} 条`);
  if (t.length > 600 * 1024) no("D-10 巨图正文有上限", `实测 ${t.length} 字`);
  if (!r.warnings.some((w) => w.includes("截断"))) no("D-10 截断有告警", r.warnings.join("；"));
}

// ---- D-11 重复连线去重 + 无名端点不编造 ----
{
  const xml = model(
    '<mxCell id="1" value="A" vertex="1" parent="0"/><mxCell id="2" value="B" vertex="1" parent="0"/>' +
      '<mxCell id="e1" edge="1" source="1" target="2" parent="0"/><mxCell id="e2" edge="1" source="1" target="2" parent="0"/>' +
      '<mxCell id="9" edge="1" source="1" target="X" parent="0"/>',
  );
  const r = mxGraphToText(Buffer.from(wrap(xml), "utf8"));
  eq("D-11 同一对端点只留一条", (text(r).match(/A -> B/g) || []).length, 1);
  lacks("D-11 无名端点不编造节点", text(r), " -> X");
  has("D-11 无名连线计入说明", text(r), "未列出");
}

// ---- D-12 上传分类：drawio 交给 Worker，mmd 走文本直通 ----
{
  const d = classifyFormat("水军监测.drawio", "application/xml");
  eq("D-12 drawio 不按文本直通", `${d.isText}/${d.parser}`, "false/mxgraph-text");
  const m = classifyFormat("flow.mmd", "application/octet-stream");
  eq("D-12 mmd 走文本直通", `${m.isText}/${m.parser}`, "true/markdown-passthrough");
  const o = classifyFormat("x.drawio", "");
  eq("D-12 无申报 MIME 仍识别为图", `${o.isText}/${o.parser}`, "false/mxgraph-text");
  eq("D-12 格式名在册", `${Object.keys(DIAGRAM_FORMATS).join(",")}/${DIAGRAM_FORMAT_SET.has("drawio")}`, "drawio/true");
  const p = classifyFormat("old.docx", "");
  eq("D-12 既有格式不受影响", `${p.isText}/${p.parser}`, "false/python-docx");
}

// ---- D-13 formatOf / supports：octet-stream 只靠扩展名也要认 ----
{
  let ParserService;
  try {
    // @Injectable 装饰器要 Reflect.defineMetadata；pnpm 不把它提到仓库根，从 api 包视角解析。
    requireFromApi("reflect-metadata");
    ParserService = require(path.join(apiDist, "parser", "parser.service.js")).ParserService;
  } catch (e) {
    no("D-13 ParserService 可加载", String(e));
  }
  if (ParserService) {
    eq("D-13 octet-stream + .drawio → drawio", ParserService.formatOf("application/octet-stream", "a.drawio"), "drawio");
    eq("D-13 大写扩展名", ParserService.formatOf("", "A.DRAWIO"), "drawio");
    eq("D-13 非图格式不受影响", ParserService.formatOf("application/pdf", "a.pdf"), "pdf");
    const svc = new ParserService();
    eq("D-13 supports(drawio) 与 OCR 开关无关", svc.supports("drawio"), true);
  }
}

console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
