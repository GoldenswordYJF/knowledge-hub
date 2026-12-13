// 公众号分享页（JS 直出正文）抽取验收：服务端 HTML 没有 #js_content，正文在
// og:description 里（HTML 实体 + \xNN 双重转义）。旧逻辑 Readability 取不到任何内容，
// 剪藏终态 CRAWL_EMPTY「页面没有可提取的正文」；这里锁定兜底抽取的回归。
// 运行：node tools/probe-crawl-wechat.mjs   （需先构建 apps/api：tsc -p tsconfig.json）
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modPath = join(here, "..", "apps", "api", "dist", "crawls", "crawl-extract.js");
if (!existsSync(modPath)) {
  console.error(`缺少 ${modPath}，先构建 apps/api`);
  process.exit(2);
}
const { extractArticle } = createRequire(import.meta.url)(modPath);
const fixture = readFileSync(join(here, "fixtures", "wechat-share-page.html"), "utf8");

let pass = 0, fail = 0;
const want = (id, cond, msg, extra = "") =>
  cond ? (console.log(`PASS ${id} ${msg}`), pass++) : (console.log(`FAIL ${id} ${msg}  :: ${extra}`), fail++);

// 1. 公众号分享页：og:description 兜底
const a = extractArticle(fixture, "https://mp.weixin.qq.com/s/7WertXoVa6d3KdPdGzlh4w");
want("W-01", !!a, "分享页应能抽出正文");
if (a) {
  want("W-02", a.title === "从Context到Harness：Agent 八层的职责", "标题取 og:title", a.title);
  want("W-03", a.markdown.includes("Agent 不是") && a.markdown.includes("Context（工作台）"),
    "正文内容完整", a.markdown.slice(0, 80));
  want("W-04", a.html.includes("<br") || /<p>/.test(a.html), "换行转成段落或 br", a.html.slice(0, 120));
  want("W-05", /#AIAgent/.test(a.markdown) && !/\\x[0-9a-fA-F]{2}/.test(a.html) && !/&lt;|&quot;/.test(a.html),
    "话题链接文本保留且转义已解开", a.markdown.slice(-80));
  want("W-06", a.images.length >= 1 && a.images[0].startsWith("https://mmbiz.qpic.cn/"),
    "图片进入列表", JSON.stringify(a.images));
  want("W-07", a.textChars > 150, "正文字数门限", String(a.textChars));
  const gallery = ["gal001", "gal002", "gal003"].map(
    (g) => `https://mmbiz.qpic.cn/sz_mmbiz_png/${g}/0?wx_fmt=png&from=appmsg`,
  );
  want("W-10", JSON.stringify(a.images) === JSON.stringify(gallery),
    "图集按原文顺序全部抓取且转义已解", JSON.stringify(a.images));
  want("W-11", !a.html.includes("nested-00") && !a.images.some((u) => u.includes("&amp;") || u.includes("\\x")),
    "跳过 watermark_info 且 URL 无残留转义", JSON.stringify(a.images));
  want("W-12", a.images.length === 3, "有图集时不用 og:image 重复封面", String(a.images.length));
}

// 1b. 无图集的纯文字分享页：退回单张 og:image 封面
const noGallery = fixture.replace(/picture_page_info_list: \[[\s\S]*?\n  \],\n/, "");
const c = extractArticle(noGallery, "https://mp.weixin.qq.com/s/7WertXoVa6d3KdPdGzlh4w");
want("W-13", !!c && c.images.length === 1 && c.images[0].includes("mmbiz_jpg"),
  "无图集时用 og:image 封面", c ? JSON.stringify(c.images) : "null");

// 2. 普通文章回归：Readability 路径不受兜底影响
const normal = `<!DOCTYPE html><html><head><title>普通文章标题</title></head><body>
<article><h1>普通文章标题</h1>
<p>${"这是一段用于验证普通网页抽取路径仍然正常的正文。".repeat(20)}</p>
<p>第二段含有关键词 NORMAL-OK。</p></article></body></html>`;
const b = extractArticle(normal, "https://example.com/post");
want("W-08", !!b && b.markdown.includes("NORMAL-OK"), "普通文章仍走 Readability", b ? b.title : "null");
want("W-09", !!b && b.images.length === 0, "普通文章不注入封面", b ? JSON.stringify(b.images) : "null");

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
