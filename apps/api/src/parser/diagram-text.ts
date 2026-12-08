/**
 * 三期 T0.5：drawio（mxGraph）正文抽取。
 *
 * mxGraph 的"文字"本来就写在 XML 属性里，所以不必请 Python 解析器：纯 Node 解一遍
 * 就能让图里的节点/连线进倒排与向量。渲染属于 T2，这里只负责"可检索"。
 *
 * 三份现实约束（实测 水军监测.drawio，26,075 B，54 mxCell / 26 vertex / 26 edge）：
 * - `<diagram>` 体要么内联 `<mxGraphModel>`，要么是 base64(deflateRaw(encodeURIComponent(xml)))；
 * - `value="..."` 在 `html=1` 样式下是**转义过的 HTML**，直接取属性会灌进整段内联 CSS；
 * - 连线的端点只有 id，必须先建 id→标签表再落地成 `A -> B：条件`。
 */
import { inflateRawSync, unzipSync } from "node:zlib";

/** 扩展名 → 格式名：Worker 据此走纯 Node 分支（不占解析器环境，也不受 KH_OCR 开关影响）。 */
export const DIAGRAM_FORMATS: Record<string, string> = { drawio: "drawio" };

/** 已由纯 Node 覆盖的格式集合（supports() 与解析分支共用一份真相）。 */
export const DIAGRAM_FORMAT_SET = new Set<string>(Object.values(DIAGRAM_FORMATS));

/** 原文上限：上传上限 100 MB，但 mxGraph XML 到不了这个量级，超了就是拿错文件，不值得冒险解压。 */
const MAX_RAW_BYTES = 16 * 1024 * 1024;
/** 解压后上限：防 deflate 炸弹（base64 几百 KB 能还原成几十 MB）。 */
const MAX_XML_BYTES = 32 * 1024 * 1024;
/** 单页正文上限：分块器还要按 token 切，这里先拦住病态图。 */
const MAX_TEXT_CHARS = 512 * 1024;
const MAX_ITEMS_PER_PAGE = 3000;

export interface DiagramTextResult {
  pages: { pageNo: number; text: string }[];
  warnings: string[];
  meta: Record<string, unknown>;
  /** 重试也不会变好的情况，交给 ParserService 转成 ParseTerminalError（本模块不引 Nest 依赖）。 */
  terminal?: { code: string; message: string };
}

interface DiagramPart {
  name: string;
  xml: string | null;
  compressed: boolean;
}

export function mxGraphToText(body: Buffer): DiagramTextResult {
  const warnings: string[] = [];
  if (body.length > MAX_RAW_BYTES) {
    return {
      pages: [],
      warnings,
      meta: {},
      terminal: { code: "DRAWIO_TOO_LARGE", message: `drawio 原文 ${body.length} B 超过抽取上限 ${MAX_RAW_BYTES} B` },
    };
  }
  const doc = body.toString("utf8").replace(/^﻿/, "");
  const parts = splitDiagrams(doc, warnings);
  if (!parts.length && !warnings.length) warnings.push("未发现 mxfile/diagram 结构");

  const pages: { pageNo: number; text: string }[] = [];
  let vertices = 0;
  let edgeTags = 0;
  let labeled = 0;
  let compressed = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.compressed) compressed += 1;
    if (part.xml === null) {
      pages.push({ pageNo: i + 1, text: `页面：${part.name}\n（该页内容无法解出，可能是加密或新版本压缩格式）` });
      continue;
    }
    const g = readGraph(part.xml);
    vertices += g.vertices;
    edgeTags += g.edgeTags;
    labeled += g.order.length;
    pages.push({ pageNo: i + 1, text: renderPage(part.name, g, warnings) });
  }
  return {
    pages,
    warnings,
    meta: { engine: "mxgraph", diagrams: parts.length, vertices, edges: edgeTags, labels: labeled, compressed_pages: compressed },
  };
}

/** `<diagram>` 不嵌套，所以按标签配对切即可；自闭合的空页要单独放行。 */
function splitDiagrams(doc: string, warnings: string[]): DiagramPart[] {
  const out: DiagramPart[] = [];
  const open = /<diagram\b([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(doc))) {
    const attrs = parseAttrs(m[1] ?? "");
    const name = attrs.name || `第 ${out.length + 1} 页`;
    if (m[2] === "/") {
      out.push({ name, xml: "", compressed: false });
      continue;
    }
    const end = doc.indexOf("</diagram>", open.lastIndex);
    const body = (end < 0 ? doc.slice(open.lastIndex) : doc.slice(open.lastIndex, end)).trim();
    open.lastIndex = end < 0 ? doc.length : end + "</diagram>".length;
    if (end < 0) warnings.push(`${name}：缺少 </diagram>，按残段处理`);
    out.push(body.startsWith("<") ? { name, xml: body, compressed: false } : decodeDiagram(body, name, warnings));
  }
  if (out.length) return out;
  if (doc.includes("<mxGraphModel")) return [{ name: "第 1 页", xml: doc, compressed: false }];
  return [];
}

/** 经典链是 base64 → raw deflate → percent-encode → UTF-8 XML；少了某一级的老文件按回退顺序试。 */
function decodeDiagram(b64: string, name: string, warnings: string[]): DiagramPart {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(b64.replace(/\s+/g, ""), "base64");
  } catch {
    bytes = Buffer.alloc(0);
  }
  if (!bytes.length) {
    warnings.push(`${name}：内容不是可用 base64`);
    return { name, xml: null, compressed: true };
  }
  for (const inflate of [inflateRawSync, unzipSync] as const) {
    try {
      const xml = toXml(inflate(bytes, { maxOutputLength: MAX_XML_BYTES }));
      if (xml !== null) return { name, xml, compressed: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_BUFFER_OUT_OF_BOUNDS") {
        warnings.push(`${name}：解压后超过 ${MAX_XML_BYTES} B 上限，跳过`);
        return { name, xml: null, compressed: true };
      }
    }
  }
  warnings.push(`${name}：解压失败，跳过`);
  return { name, xml: null, compressed: true };
}

/** 解出来的字节有三种长相：percent-encode 的 ASCII、直接 UTF-8 XML、乱码。只认前两种。 */
function toXml(bytes: Buffer): string | null {
  const bin = bytes.toString("latin1");
  if (/^\s*</.test(bin)) return bytes.toString("utf8");
  const decoded = uriDecode(bin);
  if (/^\s*</.test(decoded)) return decoded;
  const asUtf8 = bytes.toString("utf8");
  return /^\s*</.test(asUtf8) ? asUtf8 : null;
}

function uriDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface Graph {
  labels: Map<string, string>;
  order: string[];
  edges: { from: string; to: string; label: string }[];
  vertices: number;
  edgeTags: number;
}

function readGraph(xml: string): Graph {
  const labels = new Map<string, string>();
  const order: string[] = [];
  const edges: { from: string; to: string; label: string }[] = [];
  const seenEdge = new Set<string>();
  let vertices = 0;
  let edgeTags = 0;
  const tag = /<(mxCell|object|UserObject)\b([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(xml))) {
    const a = parseAttrs(m[2] ?? "");
    const id = a.id ?? "";
    // 只有 style 里声明了 html=1 才按 HTML 剥标签；否则 value 里的 `<` 是正文，不能当标记吃掉。
    const html = /(?:^|[;&\s])html=1(?:[;&\s]|$)/.test(a.style ?? "");
    const label = toPlainText(a.value ?? a.label ?? "", html);
    const from = a.source ?? "";
    const to = a.target ?? "";
    if (a.vertex === "1") vertices += 1;
    const isEdge = a.edge === "1" || (!!from && !!to);
    if (isEdge) {
      edgeTags += 1;
      if (from && to && !seenEdge.has(`${from}\u0000${to}\u0000${label}`)) {
        seenEdge.add(`${from}\u0000${to}\u0000${label}`);
        edges.push({ from, to, label });
      }
      if (id && label && !labels.has(id)) labels.set(id, label);
      continue;
    }
    const isNode = a.vertex === "1" || (m[1] !== "mxCell" && !!label);
    if (id && label && isNode && !labels.has(id)) {
      labels.set(id, label);
      order.push(id);
    }
  }
  return { labels, order, edges, vertices, edgeTags };
}

/** 一页的可检索文本：标题 + 去重节点名 + 连线拓扑（端点 id 换成名字）。 */
function renderPage(name: string, g: Graph, warnings: string[]): string {
  const lines: string[] = [`页面：${name}`, "", `节点（${g.order.length}）：`];
  let chars = 0;
  let kept = 0;
  const push = (s: string): boolean => {
    chars += s.length + 1;
    if (chars > MAX_TEXT_CHARS) return false;
    lines.push(s);
    kept += 1;
    return true;
  };
  const texts = new Set<string>();
  for (const id of g.order) {
    const t = g.labels.get(id) ?? "";
    if (texts.has(t)) continue;
    texts.add(t);
    if (!push(t)) break;
  }
  if (kept < g.order.length) lines.push(`（节点过多，已截断至 ${kept} 条）`);

  lines.push("", `连线（${g.edges.length}）：`);
  let drawn = 0;
  for (const e of g.edges) {
    const from = g.labels.get(e.from);
    const to = g.labels.get(e.to);
    if (!from || !to) continue;
    if (!push(`${from} -> ${to}${e.label ? `：${e.label}` : ""}`)) break;
    drawn += 1;
  }
  const skipped = g.edges.length - drawn;
  if (skipped > 0) lines.push(`（连线 ${skipped} 条端点无名或超出上限，未列出）`);
  if (chars > MAX_TEXT_CHARS) warnings.push(`${name}：正文超过 ${MAX_TEXT_CHARS} 字，已截断`);
  return lines.join("\n");
}

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_:][-.\w:]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) out[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? "");
  return out;
}

const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/gi, (all, g: string) => {
    if (g[0] === "#") {
      const hex = g[1] === "x" || g[1] === "X";
      const cp = Number.parseInt(hex ? g.slice(2) : g.slice(1), hex ? 16 : 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
    }
    return NAMED[g.toLowerCase()] ?? all;
  });
}

/**
 * value 进到这里时 XML 层实体已由 parseAttrs 还原，所以只剩两层情形：
 * - html=1：串本身是 HTML 源码，剥标签后再解一层实体（源文件的 `&amp;lt;` 到这里是 `&lt;`）；
 * - 否则：整串就是正文，尖括号要留着。
 */
function toPlainText(value: string, html: boolean): string {
  if (!value) return "";
  let s = value;
  if (html) {
    s = s.replace(/<(?:br|p|div|li|tr)\b[^>]*>/gi, " ").replace(/<[^>]*>/g, " ");
    s = decodeEntities(s);
  }
  return s.replace(/\s+/g, " ").trim();
}
