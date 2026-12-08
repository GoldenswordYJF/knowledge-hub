import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import sanitizeHtml from "sanitize-html";
import { uuidv7 } from "@kh/shared";
import type { PrismaService } from "../prisma/prisma.service";
import type { StoragePort } from "../storage/storage.port";
import { fetchImage } from "./crawl-fetch";

const MAX_IMAGES = 30;
const PER_IMAGE_BYTES = 8 * 1024 * 1024;
const TOTAL_IMAGE_BYTES = 30 * 1024 * 1024;

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export interface LocalizeResult {
  html: string;
  total: number;
  downloaded: number;
}

/** 正文插图落对象存储：同一张图按 sha256 复用，失败的单图保留远程地址不影响正文。 */
export async function localizeImages(
  html: string,
  images: string[],
  deps: {
    prisma: PrismaService;
    storage: StoragePort;
    pageId: string;
    referer: string;
    allowPrivate: boolean;
  },
): Promise<LocalizeResult> {
  const unique = [...new Set(images)].slice(0, MAX_IMAGES);
  const localByUrl = new Map<string, string>();
  let budget = TOTAL_IMAGE_BYTES;
  let downloaded = 0;

  for (const url of unique) {
    if (budget <= 0) break;
    try {
      const img = await fetchImage(url, {
        timeoutMs: 15_000,
        maxRedirects: 3,
        maxBytes: Math.min(PER_IMAGE_BYTES, budget),
        referer: deps.referer,
        allowPrivate: deps.allowPrivate,
      });
      const mime = img.contentType.split(";")[0]!.trim().toLowerCase();
      const ext = IMAGE_EXT[mime];
      if (!ext) continue;
      const sha256 = createHash("sha256").update(img.raw).digest("hex");
      const key = `images/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}.${ext}`;
      let object = await deps.prisma.object.findUnique({ where: { sha256 } });
      if (!object) {
        await deps.storage.put(key, img.raw);
        object = await deps.prisma.object.upsert({
          where: { sha256 },
          create: {
            id: uuidv7(),
            sha256,
            mime,
            size: BigInt(img.raw.length),
            storageKey: key,
            kind: "attachment",
            createdBy: null,
          },
          update: {},
        });
      }
      await deps.prisma.pageObject.upsert({
        where: { pageId_objectId_role: { pageId: deps.pageId, objectId: object.id, role: "attachment" } },
        create: { pageId: deps.pageId, objectId: object.id, role: "attachment" },
        update: {},
      });
      localByUrl.set(url, `/pages/${deps.pageId}/objects/${object.id}/preview`);
      budget -= img.raw.length;
      downloaded += 1;
    } catch {
      // 图床拒绝/超时/非图片：正文保留原地址，抓取本身不算失败。
    }
  }

  if (!localByUrl.size) return { html, total: unique.length, downloaded: 0 };

  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  for (const img of Array.from(dom.window.document.querySelectorAll("img"))) {
    const local = localByUrl.get(img.getAttribute("src") ?? "");
    if (local) img.setAttribute("src", local);
  }
  return { html: dom.window.document.body.innerHTML, total: unique.length, downloaded };
}

const ALLOWED_STYLE = {
  "text-align": [/^(left|right|center|justify)$/],
  width: [/^\d+(\.\d+)?(px|%|em|rem|ex|ch)$/],
  "max-width": [/^\d+(\.\d+)?(px|%|em|rem|ex|ch)$/],
  "min-width": [/^\d+(\.\d+)?(px|%|em|rem|ex|ch)$/],
  height: [/^\d+(\.\d+)?(px|%|em|rem|ex|ch)$/],
  "max-height": [/^\d+(\.\d+)?(px|%|em|rem)$/],
  margin: [/^[\d.%\spxemr\-auto]+$/],
  "margin-top": [/^[\d.%\spxemr\-auto]+$/],
  "margin-bottom": [/^[\d.%\spxemr\-auto]+$/],
  "margin-left": [/^[\d.%\spxemr\-auto]+$/],
  "margin-right": [/^[\d.%\spxemr\-auto]+$/],
  padding: [/^[\d.%\spxemr]+$/],
  "padding-top": [/^[\d.%\spxemr]+$/],
  "padding-bottom": [/^[\d.%\spxemr]+$/],
  "padding-left": [/^[\d.%\spxemr]+$/],
  "padding-right": [/^[\d.%\spxemr]+$/],
  "font-size": [/^\d+(\.\d+)?(px|%|em|rem)$/],
  "font-weight": [/^(normal|bold|[1-9]00)$/],
  "font-style": [/^(normal|italic)$/],
  "line-height": [/^[\d.]+(px|%|em|rem)?$/],
  color: [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d.,%\s]+\)$/i],
  "background-color": [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d.,%\s]+\)$/i, /^transparent$/],
  border: [/^[\dpx\ssolid#a-z]+$/i],
  "border-top": [/^[\dpx\ssolid#a-z]+$/i],
  "border-bottom": [/^[\dpx\ssolid#a-z]+$/i],
  "border-left": [/^[\dpx\ssolid#a-z]+$/i],
  "border-right": [/^[\dpx\ssolid#a-z]+$/i],
  "border-color": [/^#[0-9a-f]{3,8}$/i, /^rgba?\([\d.,%\s]+\)$/i],
  "border-collapse": [/^(collapse|separate)$/],
  "vertical-align": [/^(top|middle|bottom|baseline)$/, /^-?\d+(\.\d+)?(px|em|rem|ex|ch|%)$/],
  float: [/^(left|right|none)$/],
  display: [/^(block|inline|inline-block|table|table-row|table-cell|none|flex)$/],
  "text-indent": [/^\d+(\.\d+)?(px|em|rem)$/],
  "white-space": [/^(normal|pre|pre-wrap|nowrap)$/],
  "overflow-x": [/^(auto|scroll|hidden|visible)$/],
  "list-style-type": [/^(disc|circle|square|decimal|lower-alpha|upper-alpha)$/],
  "text-decoration": [/^(none|underline|line-through)$/],
};

/**
 * 公众号/编辑器（mdnice）把公式导出成 MathJax 离线 SVG；旧白名单没有矢量标签，
 * 整段公式连同 <section data-formula> 的子节点被剥空——正文只剩“公式没了”。
 * 这里只放行 MathJax 实际产出的标签与属性，值再逐项校验（fill/stroke 禁 url()，
 * 避免 SVG 画笔引用触发外链请求）。不在表内的子元素整支移除。
 */
const SVG_SUBSET: Record<string, Set<string>> = {
  svg: new Set(["xmlns", "viewbox", "role", "focusable", "aria-hidden", "width", "height", "x", "y"]),
  g: new Set(["data-mml-node", "data-mjx-texclass", "transform", "stroke", "fill", "stroke-width"]),
  path: new Set(["d", "data-c", "transform"]),
  rect: new Set(["x", "y", "width", "height", "fill", "stroke"]),
  text: new Set(["data-variant", "transform", "font-size", "font-family"]),
  tspan: new Set<string>(),
};
const SAFE_PAINT = /^(currentcolor|none|transparent|#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([\d.,%\s/]+\)|[a-z]{3,20})$/i;
const SAFE_LENGTH = /^-?\d+(\.\d+)?(px|%|em|rem|ex|ch)?$/i;
const SAFE_TRANSFORM = /^[-\d.,()\sa-z]{1,200}$/i;

function enforceSvgSubset(html: string): string {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  for (const svg of Array.from(dom.window.document.querySelectorAll("svg"))) {
    for (const el of Array.from(svg.querySelectorAll("*"))) {
      if (!el.isConnected) continue;
      const tag = el.tagName.toLowerCase();
      const allowed = SVG_SUBSET[tag];
      if (!allowed) {
        el.remove();
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name === "style") {
          if (/url\s*\(|expression\s*\(/i.test(attr.value)) el.removeAttribute(attr.name);
          continue;
        }
        if (name === "class") continue;
        if (!allowed.has(name)) {
          el.removeAttribute(attr.name);
          continue;
        }
        const ok =
          name === "fill" || name === "stroke" ? SAFE_PAINT.test(attr.value)
          : name === "stroke-width" ? /^\d+(\.\d+)?$/.test(attr.value)
          : name === "x" || name === "y" || name === "width" || name === "height" ? SAFE_LENGTH.test(attr.value)
          : name === "viewbox" ? /^-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+$/.test(attr.value)
          : name === "transform" ? SAFE_TRANSFORM.test(attr.value)
          : name === "font-size" ? SAFE_LENGTH.test(attr.value)
          : name === "font-family" ? /^[\w\s,'"-]{1,40}$/.test(attr.value)
          : name === "d" ? /^[\s\d.,MmZzLlHhVvCcSsQqTtAa+\-eE]{1,20000}$/.test(attr.value)
          : true;
        if (!ok) el.removeAttribute(attr.name);
      }
    }
    // 代码块里也有空的装饰性 <svg>；清洗后没有任何图形就整支删掉，避免留下死节点。
    if (!svg.querySelector("path,rect,text,tspan")) svg.remove();
  }
  return dom.window.document.body.innerHTML;
}

/** 正文 HTML 白名单清洗：保留表格/图片/版式与公众号公式 SVG，去掉脚本、事件与站外样式。 */
export function sanitizeClipHtml(input: string): string {
  const cleaned = sanitizeHtml(input, {
    allowedTags: [
      ...new Set([
        ...sanitizeHtml.defaults.allowedTags,
        "img",
        "figure",
        "figcaption",
        "section",
        "span",
        "del",
        "sup",
        "sub",
        "u",
        "mark",
        "colgroup",
        "col",
        "caption",
        "video",
        "source",
        "svg",
        "g",
        "path",
        "rect",
        "text",
        "tspan",
      ]),
    ],
    allowedAttributes: {
      "*": ["style", "class", "align", "width", "height", "valign", "colspan", "rowspan"],
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt", "title", "width", "height", "loading"],
      video: ["src", "poster", "controls", "width", "height"],
      source: ["src", "type"],
      svg: ["xmlns", "viewbox", "role", "focusable", "aria-hidden", "width", "height", "x", "y"],
      g: ["data-mml-node", "data-mjx-texclass", "transform", "stroke", "fill", "stroke-width"],
      path: ["d", "data-c", "transform"],
      rect: ["x", "y", "width", "height", "fill", "stroke"],
      text: ["data-variant", "transform", "font-size", "font-family"],
      tspan: [],
    },
    allowedSchemes: ["http", "https"],
    allowProtocolRelative: false,
    allowedStyles: { "*": ALLOWED_STYLE },
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener noreferrer" }),
      img: (tagName, attribs) => ({ tagName, attribs: { ...attribs, loading: "lazy" } }),
      video: (tagName, attribs) => ({ tagName, attribs: { ...attribs, controls: "controls" } }),
    },
  });
  return cleaned.includes("<svg") ? enforceSvgSubset(cleaned) : cleaned;
}