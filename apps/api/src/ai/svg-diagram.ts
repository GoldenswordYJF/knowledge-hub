import { JSDOM } from "jsdom";

const MAX_SVG_CHARS = 256 * 1024;
const MAX_NODES = 1500;
const MAX_DEPTH = 32;
const SVG_NS = "http://www.w3.org/2000/svg";

const ELEMENTS = new Set([
  "svg", "g", "defs", "title", "desc", "linearGradient", "radialGradient", "stop", "marker",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
  "clipPath",
]);
const GRAPHICS = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
const GLOBAL_ATTRS = new Set([
  "id", "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry",
  "d", "points", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray",
  "stroke-dashoffset", "stroke-miterlimit", "opacity", "fill-opacity", "stroke-opacity", "font-family",
  "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline", "alignment-baseline",
  "transform", "marker-start", "marker-mid", "marker-end", "vector-effect", "letter-spacing", "dx", "dy",
  "rotate", "refX", "refY", "markerWidth", "markerHeight", "markerUnits", "orient", "gradientUnits",
  "gradientTransform", "spreadMethod", "offset", "stop-color", "stop-opacity", "clipPathUnits", "clip-path",
]);
const NUMBER_ATTRS = new Set([
  "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "stroke-width", "stroke-dashoffset",
  "stroke-miterlimit", "opacity", "fill-opacity", "stroke-opacity", "font-size", "dx", "dy",
  "rotate", "refX", "refY", "markerWidth", "markerHeight", "offset", "stop-opacity", "letter-spacing",
]);
const COLOR_ATTRS = new Set(["fill", "stroke", "stop-color"]);
const LOCAL_URL_ATTRS = new Set(["marker-start", "marker-mid", "marker-end", "clip-path"]);
const ID_REF = /^[A-Za-z_][A-Za-z0-9_.:-]{0,120}$/;
const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:px|pt|em|rem|%)?$/i;
const PATH_DATA = /^[A-Za-z0-9eE.,\s+()-]+$/;
const POINTS = /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:px|pt|em|rem|%)?(?:[\s,]+-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?:px|pt|em|rem|%)?)+$/i;
const TRANSFORM = /^[A-Za-z0-9eE.,\s+()%-]+$/;
const FONT = /^[\p{L}\p{N}\s,'"-]+$/u;

export class SvgValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SvgValidationError";
  }
}

export function sanitizeSvgDiagram(input: string): string {
  if (typeof input !== "string" || !input.trim()) throw new SvgValidationError("模型未返回 SVG");
  let source = input.replace(/^\uFEFF/, "").trim();
  if (source.length > MAX_SVG_CHARS) throw new SvgValidationError("SVG 超过 256 KB 上限");
  if (/<!DOCTYPE|<!ENTITY|<\?/i.test(source)) throw new SvgValidationError("SVG 不允许 DTD、实体或处理指令");
  const fenced = /```(?:svg|xml)?\s*([\s\S]*?)```/i.exec(source);
  if (fenced) source = fenced[1]!.trim();
  const start = source.search(/<svg(?:\s|>)/i);
  const end = source.toLowerCase().lastIndexOf("</svg>");
  if (start < 0 || end < start) throw new SvgValidationError("模型输出不是完整 SVG");
  source = source.slice(start, end + 6);

  const dom = new JSDOM(source, { contentType: "image/svg+xml" });
  const root = dom.window.document.documentElement;
  if (!root || root.localName !== "svg" || root.namespaceURI !== SVG_NS) {
    throw new SvgValidationError("SVG 根元素无效");
  }
  const viewBox = root.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (!viewBox || viewBox.length !== 4 || viewBox.some((n) => !Number.isFinite(n)) || viewBox[2]! <= 0 || viewBox[3]! <= 0) {
    throw new SvgValidationError("SVG 缺少有效 viewBox");
  }

  const ids = new Set<string>();
  const refs: string[] = [];
  let nodes = 0;
  let graphics = 0;
  const walk = (element: Element, depth: number): void => {
    nodes += 1;
    if (nodes > MAX_NODES || depth > MAX_DEPTH) throw new SvgValidationError("SVG 节点过多或嵌套过深");
    if (!ELEMENTS.has(element.localName) || element.namespaceURI !== SVG_NS) {
      throw new SvgValidationError(`SVG 元素不允许：${element.localName}`);
    }
    if (GRAPHICS.has(element.localName)) graphics += 1;

    for (const attr of Array.from(element.attributes)) {
      const name = attr.name;
      const value = attr.value;
      if (!GLOBAL_ATTRS.has(name) || name.startsWith("on")) {
        element.removeAttribute(name);
        continue;
      }
      if (name === "id") {
        if (!ID_REF.test(value) || ids.has(value)) throw new SvgValidationError("SVG id 无效或重复");
        ids.add(value);
      } else if (name === "viewBox") {
        continue;
      } else if (NUMBER_ATTRS.has(name)) {
        if (!NUMBER.test(value.trim())) element.removeAttribute(name);
      } else if (COLOR_ATTRS.has(name)) {
        if (!safeColor(value)) element.removeAttribute(name);
      } else if (LOCAL_URL_ATTRS.has(name)) {
        const match = /^url\(#([^)]+)\)$/.exec(value.trim());
        if (!match || !ID_REF.test(match[1]!)) element.removeAttribute(name);
        else refs.push(match[1]!);
      } else if (name === "d") {
        if (value.length > 50_000 || !PATH_DATA.test(value)) element.removeAttribute(name);
      } else if (name === "points") {
        if (value.length > 50_000 || !POINTS.test(value.trim())) element.removeAttribute(name);
      } else if (name === "transform" || name === "gradientTransform") {
        if (value.length > 2000 || !TRANSFORM.test(value)) element.removeAttribute(name);
      } else if (name === "font-family") {
        if (value.length > 200 || !FONT.test(value)) element.removeAttribute(name);
      } else if (["stroke-linecap", "stroke-linejoin", "text-anchor", "dominant-baseline", "alignment-baseline", "markerUnits", "orient", "gradientUnits", "spreadMethod", "clipPathUnits", "vector-effect"].includes(name)) {
        if (!/^[A-Za-z0-9 _.-]{1,80}$/.test(value)) element.removeAttribute(name);
      } else if (name === "stroke-dasharray") {
        if (!/^[\d.\s,%]+$/.test(value) || value.length > 500) element.removeAttribute(name);
      } else if (name === "font-weight") {
        if (!/^(normal|bold|[1-9]00)$/.test(value.trim())) element.removeAttribute(name);
      } else if (["width", "height"].includes(name)) {
        if (!NUMBER.test(value.trim())) element.removeAttribute(name);
      }
    }
    for (const child of Array.from(element.children)) walk(child, depth + 1);
  };
  walk(root, 0);
  if (graphics === 0) throw new SvgValidationError("SVG 未包含可显示的图形");
  const missing = refs.find((ref) => !ids.has(ref));
  if (missing) throw new SvgValidationError(`SVG 引用了不存在的内部对象：${missing}`);

  const output = new dom.window.XMLSerializer().serializeToString(root);
  if (Buffer.byteLength(output, "utf8") > MAX_SVG_CHARS) throw new SvgValidationError("清洗后的 SVG 超过 256 KB 上限");
  return output;
}

function safeColor(value: string): boolean {
  const color = value.trim();
  if (/^(none|currentColor|transparent)$/i.test(color)) return true;
  if (/^#[0-9a-f]{3,8}$/i.test(color)) return true;
  if (/^[A-Za-z]{1,32}$/.test(color)) return true;
  if (/^rgba?\([\d.%\s,+-]+\)$/i.test(color) && color.length <= 100) return true;
  const local = /^url\(#([^)]+)\)$/.exec(color);
  return !!local && ID_REF.test(local[1]!);
}
