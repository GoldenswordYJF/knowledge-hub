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
  if (!container) return null;

  const metaTitle = doc.querySelector("#activity-name")?.textContent?.trim() ?? "";
  const title = ((parsed?.title ?? "").trim() || doc.title.trim() || metaTitle || url).slice(0, 200);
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
    siteName: parsed?.siteName?.trim() || null,
    excerpt: parsed?.excerpt?.trim() || null,
    markdown,
    html: container.innerHTML,
    images,
    textChars: text.replace(/\s+/g, "").length,
  };
}