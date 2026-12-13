import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";

export interface ExtractedArticle {
  title: string;
  byline: string | null;
  siteName: string | null;
  excerpt: string | null;
  markdown: string;
  /** 正文 HTML（图片已补全为绝对地址），供阅读页保真渲染；由调用方再清洗与本地化。 */
  html: string;
  /** 正文图片的绝对地址，按出现顺序去重。 */
  images: string[];
  textChars: number;
}

function absoluteImage(raw: string | null, base: string): string | null {
  const s = raw?.trim() ?? "";
  if (!s || s.startsWith("data:")) return null;
  try {
    const u = new URL(s, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** 懒加载图：真实地址常在 data-src/data-original 上，src 只是占位。 */
function normalizeImages(container: HTMLElement, base: string): string[] {
  const images: string[] = [];
  for (const img of Array.from(container.querySelectorAll("img"))) {
    const lazy =
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src") ||
      "";
    const abs = absoluteImage(lazy, base) ?? absoluteImage(img.getAttribute("src"), base);
    if (!abs) {
      img.remove();
      continue;
    }
    img.setAttribute("src", abs);
    img.removeAttribute("data-src");
    img.removeAttribute("data-original");
    img.removeAttribute("data-lazy-src");
    img.removeAttribute("data-type");
    images.push(abs);
  }
  return [...new Set(images)];
}

/** JS 字符串转义（\xNN/\uNNNN/\n…）：公众号 og:description 是双重转义后的正文。 */
function decodeJsEscapes(input: string): string {
  return input.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g, (_m, e: string) => {
    if (e.length === 3 && e[0] === "x") return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e.length === 5 && e[0] === "u") return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e === "n") return "\n";
    if (e === "r") return "\r";
    if (e === "t") return "\t";
    return e;
  });
}

/** 图片 URL：先解 JS 转义，再解 HTML 实体（\x26amp; → &amp; → &）。 */
function decodeUrlEscapes(input: string): string {
  return decodeJsEscapes(input).replace(/&#x26;|&#38;/gi, "&").replace(/&amp;/g, "&");
}

/**
 * 公众号图集：window.cgiDataNew.picture_page_info_list 是 JS 对象字面量（裸键、单引号、
 * '1086' * 1 表达式），不是 JSON。按括号深度只取每个条目的顶层 cdn_url，跳过
 * watermark_info 等嵌套字段的 cdn_url；顺序即原文左右切换顺序。
 */
function wechatGalleryImages(rawHtml: string, url: string): string[] {
  let key = -1;
  let start = -1;
  while ((key = rawHtml.indexOf("picture_page_info_list", key + 1)) >= 0) {
    let j = key + "picture_page_info_list".length;
    while (/\s/.test(rawHtml[j] ?? "")) j++;
    if (rawHtml[j] !== ":") continue;
    j++;
    while (/\s/.test(rawHtml[j] ?? "")) j++;
    if (rawHtml[j] === "[") {
      start = j;
      break;
    }
  }
  if (start < 0) return [];

  const found: string[] = [];
  let depth = 0;
  let quote = "";
  let esc = false;
  for (let i = start; i < rawHtml.length; i++) {
    const c = rawHtml[i];
    if (quote) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "[" || c === "{") {
      depth++;
      continue;
    }
    if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) break;
      continue;
    }
    // 数组 depth=1，条目对象 depth=2；再深的 cdn_url（watermark_info 等）不算。
    if (
      depth === 2 &&
      c === "c" &&
      rawHtml.startsWith("cdn_url", i) &&
      !/[A-Za-z0-9_$]/.test(rawHtml[i - 1] ?? " ")
    ) {
      let k = i + "cdn_url".length;
      while (/\s/.test(rawHtml[k] ?? "")) k++;
      if (rawHtml[k] !== ":") continue;
      k++;
      while (/\s/.test(rawHtml[k] ?? "")) k++;
      const q = rawHtml[k];
      if (q !== "'" && q !== '"') continue;
      const from = k + 1;
      let to = from;
      let e2 = false;
      for (; to < rawHtml.length; to++) {
        const ch = rawHtml[to];
        if (e2) e2 = false;
        else if (ch === "\\") e2 = true;
        else if (ch === q) break;
      }
      found.push(rawHtml.slice(from, to));
    }
  }
  if (found.length === 0) return [];
  const images: string[] = [];
  for (const raw of found) {
    const abs = absoluteImage(decodeUrlEscapes(raw), url);
    if (abs) images.push(abs);
  }
  return [...new Set(images)];
}

/**
 * 公众号新版分享页（window.cgiDataNew / is_async）正文由前端 JS 渲染，服务端只有
 * 空容器 #js_base_container；正文与封面在 og:description / og:image 里（\xNN + HTML
 * 实体双重转义）。Readability 与 #js_content 都取不到时按此兜底，否则终态 CRAWL_EMPTY。
 */
function wechatShareFallback(
  doc: Document,
  rawHtml: string,
  url: string,
): { container: HTMLElement; text: string; title: string; siteName: string | null } | null {
  if (new URL(url).hostname !== "mp.weixin.qq.com") return null;
  if (!rawHtml.includes("window.cgiDataNew") && !rawHtml.includes("pages/common_share")) return null;
  const og = (name: string): string =>
    doc.querySelector(`meta[property="og:${name}"]`)?.getAttribute("content")?.trim() ?? "";
  const desc = og("description");
  if (desc.replace(/\s+/g, "").length < 200) return null;

  // \x26quot; → &quot; → 解析实体后才是带话题 <a> 的正文 HTML。
  const holder = doc.createElement("div");
  holder.innerHTML = decodeJsEscapes(desc);
  const bodyHtml = (holder.textContent ?? "").trim();
  if (bodyHtml.replace(/\s+/g, "").length < 200) return null;

  // 图集优先：原文本就是多张图左右切换，gallery[0] 即 og:image 封面；
  // 无图集（纯文字图文）才退回单张 og:image。
  const gallery = wechatGalleryImages(rawHtml, url);
  const cover = gallery.length ? null : absoluteImage(decodeJsEscapes(og("image")), url);
  const paragraphs = bodyHtml
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("");
  const images = gallery.length ? gallery : cover ? [cover] : [];
  const imageHtml = images.map((src) => `<p><img src="${src}" alt=""></p>`).join("");
  const container = doc.createElement("div");
  container.innerHTML = `${imageHtml}${paragraphs}`;
  return {
    container,
    text: (container.textContent ?? "").trim(),
    title: decodeJsEscapes(og("title")).slice(0, 200),
    siteName: og("site_name") || null,
  };
}

/** 正文清洗（设计 02 §F-10）：Readability 定正文，再转 Markdown 供检索与分块复用。 */
export function extractArticle(html: string, url: string): ExtractedArticle | null {
  let dom: JSDOM;
  try {
    dom = new JSDOM(html, { url });
  } catch {
    return null;
  }
  const doc = dom.window.document;
  const parsed = new Readability(doc).parse();

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    hr: "---",
  });
  turndown.remove(["script", "style", "noscript", "iframe"]);
  const toMarkdown = (html: string): string => {
    try {
      return turndown.turndown(html).trim();
    } catch {
      return "";
    }
  };

  let text = (parsed?.textContent ?? "").trim();
  let container: HTMLElement | null = null;
  if (parsed?.content) {
    container = doc.createElement("div");
    container.innerHTML = parsed.content;
  }

  // 公众号文章正文默认 visibility:hidden，Readability 只能取到抬头几行；
  // 正文实际在 #js_content 里，按需兜底抓取（以纯文本长度判断哪份更完整）。
  if (!container || text.replace(/\s+/g, "").length < 200) {
    const box = doc.querySelector<HTMLElement>("#js_content");
    if (box) {
      box.querySelectorAll("script,style").forEach((n) => n.remove());
      const altText = (box.textContent ?? "").trim();
      if (altText.replace(/\s+/g, "").length > text.replace(/\s+/g, "").length) {
        container = box;
        text = altText;
      }
    }
  }
  const fallback = container ? null : wechatShareFallback(doc, html, url);
  if (!container && fallback) {
    container = fallback.container;
    text = fallback.text;
  }
  if (!container) return null;

  const metaTitle = doc.querySelector("#activity-name")?.textContent?.trim() ?? "";
  const title = (
    (fallback?.title ?? "").trim() ||
    (parsed?.title ?? "").trim() ||
    metaTitle ||
    doc.title.trim() ||
    url
  ).slice(0, 200);
  // 阅读页页头已显示标题；正文若以同名标题开头会重复一遍，去掉。
  const norm = (s: string) => s.replace(/\s+/g, "");
  const leading = container.querySelector("h1, h2");
  if (leading && norm(leading.textContent ?? "") === norm(title)) leading.remove();

  const images = normalizeImages(container, url);
  let markdown = toMarkdown(container.innerHTML);
  if (!markdown) return null;
  markdown = markdown.replace(/^#\s+(.+)[ \t]*\n+/, (line, heading: string) =>
    heading.trim() === title ? "" : line,
  );

  return {
    title,
    byline: parsed?.byline?.trim() || null,
    siteName: parsed?.siteName?.trim() || fallback?.siteName || null,
    excerpt: parsed?.excerpt?.trim() || (fallback ? text.slice(0, 200) : null),
    markdown,
    html: container.innerHTML,
    images,
    textChars: text.replace(/\s+/g, "").length,
  };
}