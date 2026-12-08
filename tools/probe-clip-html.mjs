// 剪藏正文清洗验收：公众号公式（MathJax 离线 SVG）必须活下来，恶意 SVG 必须被剥干净。
// 运行：node tools/probe-clip-html.mjs   （需先构建 apps/api：tsc -p tsconfig.json）
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const modPath = join(here, "..", "apps", "api", "dist", "crawls", "crawl-html.js");
if (!existsSync(modPath)) {
  console.error(`缺少 ${modPath}，先构建 apps/api`);
  process.exit(2);
}
const { sanitizeClipHtml } = createRequire(import.meta.url)(modPath);

let pass = 0, fail = 0;
const ok = (id, msg, extra = "") => { console.log(`PASS ${id} ${msg}${extra ? "  :: " + extra : ""}`); pass++; };
const no = (id, msg, extra = "") => { console.log(`FAIL ${id} ${msg}  :: ${extra}`); fail++; };
const want = (id, cond, msg, extra = "") => (cond ? ok(id, msg, extra) : no(id, msg, extra));

// ── 1. 真实 mdnice/MathJax 片段（公众号导出形态） ────────────────────────────
const formula =
  '<section data-formula="F=ma" style="text-align:center;overflow-x:auto;display:block">' +
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 62 30" role="img" focusable="false" aria-hidden="true" style="vertical-align: -0.5ex; width: 10ex; height: 5ex">' +
  '<g data-mml-node="math" stroke="currentColor" fill="currentColor" stroke-width="0" transform="translate(0,0)">' +
  '<g data-mml-node="mi"><path data-c="1D439" d="M10 12 L20 24 L30 12 Z" transform="translate(5,2)"></path></g>' +
  '<g data-mml-node="mo"><path data-c="3D" d="M40 10h30v2H40Z"></path></g>' +
  '<text data-variant="normal" transform="translate(80,0)" font-family="serif" font-size="16px">F<tspan>m</tspan></text>' +
  '<rect x="1" y="2" width="60" height="28" fill="none" stroke="currentColor"></rect>' +
  "</g></svg></section>";
const fOut = sanitizeClipHtml(formula);
want("F-01", /<svg/i.test(fOut), "公式 SVG 保留");
want("F-02", /viewBox/i.test(fOut), "viewBox 保留", fOut.match(/viewBox="[^"]*"/)?.[0] ?? "缺失");
want("F-03", /<path[^>]*\sd="M10 12 L20 24 L30 12 Z"/.test(fOut), "path d 保留");
want("F-04", /data-mml-node="math"/.test(fOut), "data-mml-node 保留");
want("F-05", /stroke="currentColor"/.test(fOut), "currentColor 画笔保留");
want("F-06", /<text[^>]*font-size="16px"/.test(fOut) && /<tspan>m<\/tspan>/.test(fOut), "text/tspan 保留");
want("F-07", /vertical-align:\s*-0\.5ex/.test(fOut) && /width:\s*10ex/.test(fOut), "ex 单位样式保留");
want("F-08", /<rect[^>]*fill="none"/.test(fOut), "rect 保留");

// ── 2. 恶意 SVG：脚本/事件/外链画笔/use/foreignObject 必须消失 ────────────────
const evil =
  '<p>before</p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)">' +
  "<script>alert(2)</script>" +
  '<foreignObject><img src="x" onerror="alert(3)"></foreignObject>' +
  '<use xlink:href="http://evil.example/s.svg#g"></use>' +
  '<path d="M0 0h10v10z" fill="url(http://evil.example/p.svg#g)" stroke="url(#s)" style="fill:url(#s);width:5px"></path>' +
  '<a href="javascript:alert(4)"><text>t</text></a>' +
  "</svg><p>after</p>";
const eOut = sanitizeClipHtml(evil);
want("S-01", !/alert/.test(eOut), "无 alert");
want("S-02", !/onload|onerror/i.test(eOut), "无事件属性");
want("S-03", !/foreignObject|foreignobject/i.test(eOut), "foreignObject 移除");
want("S-04", !/<use|xlink/i.test(eOut), "use/xlink 移除");
want("S-05", !/url\s*\(/i.test(eOut), "url() 画笔/样式移除");
want("S-06", !/javascript:/i.test(eOut), "javascript: 链接移除");
want("S-07", /before/.test(eOut) && /after/.test(eOut), "正文其余内容不受影响");
want("S-08", /<path[^>]*\sd="M0 0h10v10z"/.test(eOut), "合法 path 几何保留");

// ── 3. 空壳 SVG（代码块装饰）整支移除 ───────────────────────────────────────
const empty = '<p>code</p><svg xmlns="http://www.w3.org/2000/svg" width="45" height="13" viewBox="0 0 450 130"></svg><p>tail</p>';
const mOut = sanitizeClipHtml(empty);
want("E-01", !/<svg/i.test(mOut), "清洗后为空即删除", mOut.slice(0, 60));
want("E-02", /code/.test(mOut) && /tail/.test(mOut), "前后正文保留");

// ── 4. 普通剪藏回归：表格/图片/链接照旧 ─────────────────────────────────────
const plain =
  '<h2 class="t">标题</h2><p style="text-align:center">居中</p>' +
  '<table><colgroup><col style="width:30%"></colgroup><tr><th colspan="2">表头</th></tr><tr><td>a</td><td>b</td></tr></table>' +
  '<figure><img src="https://cdn.example/i.png" width="600"><figcaption>图注</figcaption></figure>' +
  '<p><a href="https://example.com/x">外链</a> <span style="color:#ff0000;position:fixed">红</span></p>';
const pOut = sanitizeClipHtml(plain);
want("P-01", /<h2[^>]*>标题<\/h2>/.test(pOut), "标题保留");
want("P-02", /text-align:\s*center/.test(pOut), "对齐样式保留");
want("P-03", /<table>/.test(pOut) && /colspan="2"/.test(pOut) && /<col[^>]*width:30%/.test(pOut), "表格/colgroup 保留");
want("P-04", /<img[^>]*src="https:\/\/cdn.example\/i.png"[^>]*loading="lazy"/.test(pOut), "图片 + lazy 保留");
want("P-05", /<a[^>]*href="https:\/\/example.com\/x"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/.test(pOut), "外链加 target/rel");
want("P-06", /color:\s*#ff0000/.test(pOut) && !/position:\s*fixed/.test(pOut), "颜色保留、position 剥离");
want("P-07", !/<svg/i.test(pOut), "无 SVG 时不跑 SVG 清洗");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
