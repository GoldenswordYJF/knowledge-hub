import { dirname, isAbsolute, posix } from "node:path";
import type { Readable } from "node:stream";
import JSZip from "jszip";
import { JSDOM } from "jsdom";
import sanitizeHtml from "sanitize-html";

/** pptx 解包/越限失败：调用方按预览失败处理，不影响下载与已抽取正文。 */
export class PptxPreviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PptxPreviewError";
  }
}

/**
 * pptx → 已消毒的分页 HTML（与 docx 预览同构：服务端出片段，前端塞进阅读区正文）。
 *
 * 环境里没有 LibreOffice，「转 PDF / 整页位图」走不通，只能自己解 OOXML 包：
 * 按 presentation.xml 的 sldIdLst 取放映页序，逐页渲染标题 / 正文段落 / 表格 / 内嵌图，
 * 演讲者备注折进 details。图表、SmartArt、嵌入对象只是指向外部部件的引用，画不出来，只计数上报。
 *
 * 上限的来由：转换预览走 open(...,"convert")，整份对象已在内存里，而上传上限可配到 500 MB；
 * 解包时再叠一层「单条目 / 累计解压 / 单图 / 内联总预算」，zip 炸弹最坏只顶到单个条目的上限。
 */
const MAX_ENTRIES = 3000; // 实测 29 页带 76 图的 deck 共 528 条，留 5 倍余量
const MAX_SLIDES = 400;
const MAX_XML_BYTES = 8 * 1024 * 1024; // 单个 slide/notes XML 解压后
const MAX_INFLATED_BYTES = 64 * 1024 * 1024; // 整包累计解压量（含媒体）
const MAX_IMAGE_BYTES = 1 * 1024 * 1024; // 单张内联图（原始字节）
const MAX_INLINE_BYTES = 8 * 1024 * 1024; // 内联图片 base64 总预算（按编码后长度扣）
const CHROME_PLACEHOLDERS = new Set(["ftr", "sldNum", "dt", "hdr"]);
const TITLE_PLACEHOLDERS = new Set(["title", "ctrTitle"]);
const SLIDE_PATH = /^ppt\/slides\/slide\d+\.xml$/;
const MEDIA_PATH = /^ppt\/media\/[\w.@-]+$/;

/** 只为拿 DOMParser：一个 window 常驻，避免每次预览都新建 jsdom 实例。 */
let cachedParser: DOMParser | undefined;
function xmlParser(): DOMParser {
  if (!cachedParser) cachedParser = new (new JSDOM("").window.DOMParser)();
  return cachedParser;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

const attr = (el: Element, name: string): string => el.getAttribute(name) ?? "";
const children = (el: Element): Element[] => Array.from(el.children);
const byName = (el: Element, local: string): Element[] => children(el).filter((c) => c.localName === local);
/** OOXML 的前缀（a:/p:）理论上可改名，子树内按 localName 找后代更稳。 */
const descendants = (el: Element, local: string): Element[] =>
  Array.from(el.getElementsByTagName("*")).filter((c) => c.localName === local);
const firstDescendant = (el: Element, local: string): Element | undefined => descendants(el, local)[0];

function parseXml(xml: string, what: string): Element {
  // 合法 slide 里不会出现 DTD/ENTITY；挡在前面就不依赖解析器的实体展开策略。
  if (/<(!DOCTYPE|ENTITY)/i.test(xml)) throw new PptxPreviewError(`${what} 含 DTD/实体声明，已拒绝`);
  const doc = xmlParser().parseFromString(xml, "text/xml");
  const err = doc.getElementsByTagName("parsererror")[0];
  if (err) throw new PptxPreviewError(`${what} 无法解析：${(err.textContent ?? "").slice(0, 80)}`);
  const root = doc.documentElement;
  if (!root) throw new PptxPreviewError(`${what} 是空文档`);
  return root;
}

/** 累计解压预算：一次预览里所有 readBytes 共用，读一条扣一条。 */
interface Budget {
  left: number;
}

async function readBytes(file: JSZip.JSZipObject, cap: number, budget: Budget, what: string): Promise<Buffer> {
  const declared = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
  if (typeof declared === "number" && declared > cap) {
    throw new PptxPreviewError(`${what} 声明解压后 ${Math.round(declared / 1048576)} MB，超过上限 ${Math.round(cap / 1048576)} MB`);
  }
  // jszip 给的是 readable-stream@3（没有 asyncIterator），只能按事件读；越限立刻 destroy 断流，
  // 不让构造包把整页解压进内存。d.ts 只声明 nodebuffer 一档，运行时确实是 Buffer 流。
  const stream = file.nodeStream() as unknown as Readable;
  const chunks: Buffer[] = [];
  let size = 0;
  const limit: { msg: string | null } = { msg: null };
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (part: Buffer) => {
      size += part.length;
      budget.left -= part.length;
      if (size > cap || budget.left < 0) {
        limit.msg = `${what} 解压后超过上限（单条 ${Math.round(cap / 1048576)} MB / 累计 ${Math.round(MAX_INFLATED_BYTES / 1048576)} MB）`;
        stream.destroy();
        return;
      }
      chunks.push(part);
    });
    stream.on("error", (err) => reject(err instanceof PptxPreviewError ? err : new PptxPreviewError(`${what} 解压失败：${(err as Error).message}`)));
    // readable-stream@3 的 autoDestroy 是 false：正常读完只发 end，不发 close；两个都得接。
    stream.on("end", () => resolve());
    stream.on("close", () => resolve());
  });
  if (limit.msg) throw new PptxPreviewError(limit.msg);
  return Buffer.concat(chunks, size);
}

async function readText(zip: JSZip, partPath: string, budget: Budget, optional = false): Promise<string> {
  const file = zip.file(partPath);
  if (!file) {
    if (optional) return "";
    throw new PptxPreviewError(`包里缺 ${partPath}`);
  }
  return (await readBytes(file, MAX_XML_BYTES, budget, partPath)).toString("utf8");
}

interface Rel {
  path: string;
  type: string;
}

/** 部件相对路径 → 包内绝对路径；External 关系给空串（预览不访问外部地址）。 */
function resolveTarget(partPath: string, target: string, external: boolean): string {
  if (external || !target) return "";
  const clean = isAbsolute(target) ? target.slice(1) : posix.join(dirname(partPath), target);
  return posix.normalize(clean).replace(/^\.\//, "");
}

async function relsOf(zip: JSZip, partPath: string, budget: Budget): Promise<Map<string, Rel>> {
  const dir = dirname(partPath);
  const relPath = posix.join(dir, "_rels", `${partPath.slice(dir.length + 1)}.rels`);
  const map = new Map<string, Rel>();
  const xml = await readText(zip, relPath, budget, true);
  if (!xml) return map;
  for (const r of byName(parseXml(xml, relPath), "Relationship")) {
    const id = attr(r, "Id");
    if (!id) continue;
    map.set(id, { path: resolveTarget(partPath, attr(r, "Target"), attr(r, "TargetMode") === "External"), type: attr(r, "Type") });
  }
  return map;
}

/** 段落：a:r / a:fld 里的 a:t 顺次拼，a:br 记换行，缩进层级取 a:pPr@lvl。 */
function paragraph(el: Element): { text: string; lvl: number } {
  let text = "";
  for (const node of children(el)) {
    if (node.localName === "br") text += "\n";
    else if (node.localName === "r" || node.localName === "fld") {
      for (const t of byName(node, "t")) text += t.textContent ?? "";
    }
  }
  const pPr = firstDescendant(el, "pPr");
  return { text: text.replace(/[ \t]+/g, " ").trim(), lvl: Number(pPr?.getAttribute("lvl") ?? 0) || 0 };
}

function paragraphHtml(el: Element): string {
  const { text, lvl } = paragraph(el);
  if (!text) return "";
  return `<p class="pptx-p plvl${Math.min(5, Math.max(0, lvl))}">${esc(text).replace(/\n/g, "<br>")}</p>`;
}

/** txBody 内所有非空段落 → 正文 HTML；标题形状要用纯文本另包 h2（h2 里不能嵌 p）。 */
function bodyParas(txBody: Element): string {
  return byName(txBody, "p").map(paragraphHtml).filter(Boolean).join("");
}

function titleParas(txBody: Element): string {
  return byName(txBody, "p")
    .map(paragraph)
    .filter((p) => p.text)
    .map((p) => esc(p.text).replace(/\n/g, "<br>"))
    .join("<br>");
}

/** a:tbl → 行数组；单元格把多段落并成一行文本（预览不还原合并单元格之外的排版）。 */
function tableRows(tbl: Element): string[][] {
  const rows: string[][] = [];
  for (const tr of children(tbl)) {
    if (tr.localName !== "tr") continue;
    const cells: string[] = [];
    for (const tc of children(tr)) {
      if (tc.localName !== "tc") continue;
      // 段落挂在 tc > txBody > p 上，只看直接子节点会全空。
      cells.push(descendants(tc, "p").map((p) => paragraph(p).text).filter(Boolean).join(" "));
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function tableHtml(rows: string[][]): string {
  if (!rows.length) return "";
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const body = rows
    .map((r, i) => {
      const tag = i === 0 ? "th" : "td";
      const cells: string[] = [];
      for (let c = 0; c < width; c++) cells.push(`<${tag}>${esc(r[c] ?? "")}</${tag}>`);
      return `<tr>${cells.join("")}</tr>`;
    })
    .join("");
  return `<table><tbody>${body}</tbody></table>`;
}

/** 位图类型只认魔数：扩展名与 [Content_Types].xml 都能被构造，emf/wmf 浏览器也画不出来。 */
function imageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  // SVG 在 <img> 上下文里脚本不执行，base64 data URI 同样安全。
  const head = buf.subarray(0, 256).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

type MediaEntry = { mime: string; base64: string } | "skipped";

interface SlideStats {
  images: number;
  skippedImages: number;
  external: number;
  objects: number;
}

interface Ctx {
  zip: JSZip;
  rels: Map<string, Rel>;
  budget: Budget;
  media: Map<string, MediaEntry>;
  inlineLeft: number;
  stats: SlideStats;
}

/** 预读本页引用的媒体：卡单图上限、认出位图类型；base64 预算在真正写入响应时逐次扣（见 pictureHtml）。 */
async function collectMedia(ctx: Ctx): Promise<void> {
  const paths: string[] = [];
  // 同一张 logo 会被每页引用一次：按包内路径去重、预算只扣第一次，避免重复 base64 撑爆响应。
  for (const rel of ctx.rels.values()) {
    if (rel.path && MEDIA_PATH.test(rel.path) && !paths.includes(rel.path) && !ctx.media.has(rel.path)) paths.push(rel.path);
  }
  for (const p of paths) {
    const file = ctx.zip.file(p);
    if (!file) continue;
    let buf: Buffer;
    try {
      buf = await readBytes(file, MAX_IMAGE_BYTES, ctx.budget, p);
    } catch {
      ctx.media.set(p, "skipped");
      continue;
    }
    const mime = imageMime(buf);
    if (!mime) continue;
    ctx.media.set(p, { mime, base64: buf.toString("base64") });
  }
}

/** 一个形状：标题占位出 h2，其余按段落出 p；页脚/页号/日期这类装饰直接丢。 */
function shapeHtml(sp: Element): string {
  const phType = firstDescendant(sp, "ph")?.getAttribute("type") ?? "";
  if (CHROME_PLACEHOLDERS.has(phType)) return "";
  const txBody = firstDescendant(sp, "txBody");
  if (!txBody) return "";
  if (TITLE_PLACEHOLDERS.has(phType)) {
    const title = titleParas(txBody);
    return title ? `<h2>${title}</h2>` : "";
  }
  return bodyParas(txBody);
}

function pictureHtml(pic: Element, ctx: Ctx): string {
  const blip = firstDescendant(pic, "blip");
  if (!blip) return "";
  const name = firstDescendant(pic, "cNvPr")?.getAttribute("name") ?? "";
  const label = esc(name || (attr(blip, "r:embed") || attr(blip, "r:link")).slice(0, 20));
  const skip = () => {
    ctx.stats.skippedImages += 1;
    return `<div class="pptx-media-skip">图片 ${label} 未内联（超出单图 ${Math.round(MAX_IMAGE_BYTES / 1048576)} MB 或响应预算 ${Math.round(MAX_INLINE_BYTES / 1048576)} MB）</div>`;
  };
  const embed = attr(blip, "r:embed");
  if (!embed) {
    if (attr(blip, "r:link")) ctx.stats.external += 1;
    return "";
  }
  const rel = ctx.rels.get(embed);
  if (!rel) return "";
  if (!rel.path) {
    ctx.stats.external += 1;
    return "";
  }
  const media = ctx.media.get(rel.path);
  if (media === "skipped") return skip();
  if (!media) return "";
  // 预算按「实际写进响应的 base64 长度」逐次扣：同一张 logo 每页都会出现一次，只按去重后的字节算会超发。
  if (media.base64.length > ctx.inlineLeft) return skip();
  ctx.inlineLeft -= media.base64.length;
  ctx.stats.images += 1;
  return `<img src="data:${media.mime};base64,${media.base64}" alt="${label}">`;
}

function graphicFrameHtml(frame: Element, ctx: Ctx): string {
  const tbl = firstDescendant(frame, "tbl");
  if (tbl) return tableHtml(tableRows(tbl));
  ctx.stats.objects += 1; // 图表 / SmartArt / OLE：只计数量
  return "";
}

function treeHtml(container: Element, ctx: Ctx): string {
  const out: string[] = [];
  for (const el of children(container)) {
    switch (el.localName) {
      case "sp":
      case "cxnSp":
        out.push(shapeHtml(el));
        break;
      case "pic":
        out.push(pictureHtml(el, ctx));
        break;
      case "graphicFrame":
        out.push(graphicFrameHtml(el, ctx));
        break;
      case "grpSp":
        out.push(treeHtml(el, ctx));
        break;
      default:
        break;
    }
  }
  return out.filter(Boolean).join("");
}

async function slideHtml(zip: JSZip, partPath: string, budget: Budget, inlineLeft: number, media: Map<string, MediaEntry>): Promise<{ body: string; notes: string; stats: SlideStats; inlineLeft: number }> {
  const root = parseXml(await readText(zip, partPath, budget), partPath);
  const rels = await relsOf(zip, partPath, budget);
  const ctx: Ctx = { zip, rels, budget, media, inlineLeft, stats: { images: 0, skippedImages: 0, external: 0, objects: 0 } };
  await collectMedia(ctx);
  const cSld = firstDescendant(root, "cSld");
  const spTree = cSld ? firstDescendant(cSld, "spTree") : undefined;
  const body = spTree ? treeHtml(spTree, ctx) : "";

  const notesRel = [...rels.values()].find((r) => r.type.endsWith("/notesSlide"));
  let notes = "";
  if (notesRel?.path) {
    const nxml = await readText(zip, notesRel.path, budget, true);
    if (nxml) {
      const nroot = parseXml(nxml, notesRel.path);
      const paras: string[] = [];
      for (const sp of descendants(nroot, "sp")) {
        const phType = firstDescendant(sp, "ph")?.getAttribute("type") ?? "";
        if (phType && phType !== "body") continue;
        const tx = firstDescendant(sp, "txBody");
        if (tx) paras.push(...byName(tx, "p").map(paragraphHtml).filter(Boolean));
      }
      notes = paras.join("");
    }
  }
  return { body, notes, stats: ctx.stats, inlineLeft: ctx.inlineLeft };
}

/** presentation.xml 的 sldIdLst 才是放映顺序，文件名序在增删页后会错位。 */
async function slideOrder(zip: JSZip, budget: Budget): Promise<string[]> {
  const byNameSort = (): string[] =>
    Object.keys(zip.files)
      .filter((n) => SLIDE_PATH.test(n))
      .sort((a, b) => (Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) || 0) - (Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0) || 0));
  if (!zip.file("ppt/presentation.xml")) return byNameSort();
  const partPath = "ppt/presentation.xml";
  const rels = await relsOf(zip, partPath, budget);
  const root = parseXml(await readText(zip, partPath, budget), partPath);
  const lst = firstDescendant(root, "sldIdLst");
  const order: string[] = [];
  for (const sldId of lst ? children(lst) : []) {
    if (sldId.localName !== "sldId") continue;
    const rel = rels.get(attr(sldId, "r:id"));
    if (rel?.path && SLIDE_PATH.test(rel.path)) order.push(rel.path);
  }
  return order.length ? order : byNameSort();
}

const ALLOWED_TAGS = ["div", "section", "h2", "p", "br", "table", "tbody", "tr", "th", "td", "img", "details", "summary"];
const ALLOWED_CLASSES: Record<string, string[]> = {
  div: ["pptx-slides", "pptx-slide-head", "pptx-slide-body", "pptx-media-skip"],
  section: ["pptx-slide"],
  p: ["pptx-p", "plvl0", "plvl1", "plvl2", "plvl3", "plvl4", "plvl5"],
  details: ["pptx-notes"],
};

/**
 * 入口：pptx 字节 → 已消毒的分页 HTML + 未能还原部分的说明。
 * 单页画不出来不整体失败（进 messages），整包不可信或越限才抛 PptxPreviewError。
 */
export async function pptxToHtml(buffer: Buffer): Promise<{ html: string; messages: string[] }> {
  const zip = await JSZip.loadAsync(buffer).catch(() => null);
  if (!zip) throw new PptxPreviewError("不是有效的 pptx 包（zip 解不开）");
  const entryCount = Object.keys(zip.files).length;
  if (entryCount > MAX_ENTRIES) throw new PptxPreviewError(`包内条目 ${entryCount} 超过上限 ${MAX_ENTRIES}`);

  const budget: Budget = { left: MAX_INFLATED_BYTES };
  const messages: string[] = [];
  const order = await slideOrder(zip, budget);
  if (!order.length) throw new PptxPreviewError("包里没有找到幻灯片");
  const shown = order.slice(0, MAX_SLIDES);
  if (order.length > shown.length) messages.push(`共 ${order.length} 页，只渲染前 ${MAX_SLIDES} 页`);

  const stats: SlideStats = { images: 0, skippedImages: 0, external: 0, objects: 0 };
  const mediaCache = new Map<string, MediaEntry>();
  let inlineLeft = MAX_INLINE_BYTES;
  const sections: string[] = [];
  for (let i = 0; i < shown.length; i++) {
    const partPath = shown[i];
    const pageNo = i + 1;
    if (!partPath) continue;
    let slide;
    try {
      slide = await slideHtml(zip, partPath, budget, inlineLeft, mediaCache);
    } catch (err) {
      // 解压预算/单条上限是整包级红线，越了就没有后续可言；单页坏掉只跳过该页。
      if (err instanceof PptxPreviewError && /超过上限/.test(err.message)) throw err;
      messages.push(`第 ${pageNo} 页未渲染：${(err as Error).message.slice(0, 80)}`);
      continue;
    }
    stats.images += slide.stats.images;
    stats.skippedImages += slide.stats.skippedImages;
    stats.external += slide.stats.external;
    stats.objects += slide.stats.objects;
    inlineLeft = slide.inlineLeft;
    const notes = slide.notes ? `<details class="pptx-notes"><summary>备注</summary>${slide.notes}</details>` : "";
    if (!slide.body && !notes) continue;
    sections.push(
      `<section class="pptx-slide"><div class="pptx-slide-head">第 ${pageNo} 页</div><div class="pptx-slide-body">${slide.body}${notes}</div></section>`,
    );
  }
  if (!sections.length) messages.push("没有可渲染的页面内容");
  if (stats.skippedImages) messages.push(`${stats.skippedImages} 张图超出内联预算未显示，可下载原文件查看`);
  if (stats.external) messages.push(`${stats.external} 张外链图片未取（预览不访问外部地址）`);
  if (stats.objects) messages.push(`${stats.objects} 处图表/SmartArt/嵌入对象未渲染，请下载后本地打开`);

  const html = sanitizeHtml(`<div class="pptx-slides">${sections.join("")}</div>`, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      div: ["class"],
      section: ["class"],
      p: ["class"],
      img: ["src", "alt"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
      details: ["class"],
    },
    allowedClasses: ALLOWED_CLASSES,
    allowedSchemes: [],
    allowedSchemesByTag: { img: ["data"] },
    selfClosing: ["br", "img"],
  });
  return { html, messages };
}
