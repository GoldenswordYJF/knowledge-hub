// 三期 T2：把官方 viewer.diagrams.net 的只读最小子集落到 apps/web/public/viewer-assets/drawio，并钉进资产清单。
// 为什么要「构建期落盘 + 清单校验」而不是运行时拉 CDN：全离线的前提是字节自持且可核对，
// 补丁必须是脚本里写死的确定性字符串替换，落盘后再算 sha256——清单里记的是**打完补丁**的字节。
// 用法：
//   node tools/build-drawio-subset.mjs --fetch --pin   # 拉官方字节、打补丁、写清单（换版本时才用）
//   node tools/build-drawio-subset.mjs --check         # 只按清单校验已落盘字节（构建前用）
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = join(repo, "tools/viewer-assets.lock.json");
const OUT = join(repo, "apps/web/public/viewer-assets/drawio");
const ORIGIN = "https://viewer.diagrams.net";
const args = process.argv.slice(2);
const doFetch = args.includes("--fetch");
const pin = args.includes("--pin");
const checkOnly = args.includes("--check");

/** 文档级 CSP：spike 实测不需要 'unsafe-eval'，worker/child/frame/object 全关；这是纵深防御，出站判据仍是 CDP 网络账。 */
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'none'; child-src 'none'; frame-src 'none'; " +
  "object-src 'none'; form-action 'none'; base-uri 'none'";

const STUB = (why) => `/* kh-drawio-subset 自著桩：${why} */\n`;

/**
 * 每条 source 都要么是官方字节 + 确定性补丁，要么是本仓自著文件（fetched:false）。
 * patch 里 expect 是硬约束：命中数不对就整体失败，不允许「悄悄少打了一处」。
 */
const SOURCES = [
  {
    id: "drawio-index",
    target: "index.html",
    note: "官方 index.html 裁掉外链元信息与图标引用，写死 CSP；**不得预加载 app.min.js**（bootstrap.js 的 mxscript 回调链是唯一启动路径）。",
    patch: (s) => [
      { re: /<meta charset="utf-8">/, to: `<meta charset="utf-8">\n    <meta http-equiv="Content-Security-Policy" content="${CSP}"`, expect: 1 },
      { re: /<link rel="canonical"[^>]*>\s*/g, to: "", expect: 1 },
      { re: /<link rel="manifest"[^>]*>\s*/g, to: "", expect: 1 },
      { re: /<link rel="apple-touch-icon"[^>]*>\s*/g, to: "", expect: 1 },
      { re: /<meta name="msapplication-config"[^>]*>\s*/g, to: "", expect: 1 },
      { re: /<meta itemprop="image"[^>]*>\s*/g, to: "", expect: 1 },
      { re: /<link rel="stylesheet" media="\(forced-colors: active\)"[^>]*>\s*/g, to: "", expect: 1 },
    ],
  },
  { id: "drawio-bootstrap", target: "js/bootstrap.js", note: "官方启动脚本；fusion 构建令牌未替换会去 preload fusion.min.css，钉成 none。",
    patch: (s) => [{ re: /'@FUSION-THEME@'/, to: "'none'", expect: 1 }] },
  { id: "drawio-main", target: "js/main.js", note: "官方 main.js（App.main 入口）。" },
  {
    id: "drawio-app",
    target: "js/app.min.js",
    note: "官方引擎字节：裁掉 2 处 serviceWorker.register（§0 承重事实：SW 的 fetch 不受文档 CSP 约束），6 处 fonts.googleapis.com（含 2 处百分号编码）换成不可解析域；启动形状库清单改成 KH_SHAPE_SETS()（R-1052：官方非 dev 分支无条件加载 shapes+stencils+extensions 三件，真实 stencils 有 2.82 MB gz，只读预览必须按需）。其余域名只出现在帮助链接与示例数据里，只读嵌入不触达，出站判据交给 CDP 网络账。",
    patch: (s) => [
      { re: /navigator\.serviceWorker\.register\(/g, to: "KH_SW_DISABLED(", expect: 2 },
      { re: /fonts\.googleapis\.com/g, to: "fonts.kh-offline.invalid", expect: 6 },
      {
        re: /App\.loadScripts\(\["js\/shapes-14-6-5\.min\.js","js\/stencils\.min\.js","js\/extensions\.min\.js"\],C,/,
        to: "App.loadScripts(KH_SHAPE_SETS(),C,",
        expect: 1,
      },
    ],
    prefix:
      "/* kh-drawio-subset：官方 viewer 只读子集，serviceWorker.register 已被裁掉，字体域已失效。 */\n" +
      "var KH_SW_DISABLED=function(){return Promise.resolve({installing:null,waiting:null,active:null," +
      "onstatechange:null,update:function(){return Promise.resolve(null);},unregister:function(){return Promise.resolve(false);}});};\n" +
      // shapes-14-6-5 是 JS 实现的旧版形状（193 KB gz，注册 91 个形状），随帧启动；
      // stencils 是 202 套外部形状包（2.82 MB gz），只在父页确认图里引用了它才加载；
      // extensions 是编辑器插件包（ELK/Tidy/vsdx 导入），只读预览不加载，文件留自著桩兜住按需分支。
      "var KH_SHAPE_SETS=function(){var a=[\"js/shapes-14-6-5.min.js\"];" +
      "try{if(typeof urlParams!==\"undefined\"&&urlParams.khStencils===\"1\"){a.push(\"js/stencils.min.js\");}}catch(e){}" +
      "return a;};\n",
  },
  { id: "drawio-grapheditor-css", target: "styles/grapheditor.css", note: "官方样式（url() 全是 data:，无外链）。" },
  { id: "drawio-mxgraph-common-css", target: "mxgraph/css/common.css", note: "mxGraph 基础样式，缺了图元没尺寸。" },
  { id: "drawio-dia-txt", target: "resources/dia.txt", note: "官方英文资源串（缺则界面文案报错）。" },
  { id: "drawio-dia-zh", target: "resources/dia_zh.txt", note: "中文资源串（?lang=zh 走它；opaque origin 下这趟 XHR 算跨源，服务侧必须带 ACAO）。" },
  { id: "drawio-preconfig", target: "js/PreConfig.js", fetched: false, body: STUB("bootstrap 用它做 mxscript 回调锚点；官方版只设 CDN/日志变量，自持不需要") + "window.DRAWIO_LOG_URL = \"\";\n", note: "自著 2 行桩：保住 bootstrap 的加载链，同时把遥测域钉死为空。" },
  { id: "drawio-postconfig", target: "js/PostConfig.js", fetched: false, body: STUB("bootstrap 末尾固定请求它"), note: "自著 1 行桩。" },
  // 形状库两条从桩换成官方真字节：实测零外链、零网络调用（宿主关键字计数全 0），自持不引入出站面。
  // 判定依据（R-1051）：registerShape 719 处 / stencils 内联 base64+deflate 形状定义。
  {
    id: "drawio-shapes-legacy",
    target: "js/shapes-14-6-5.min.js",
    note: "官方 14.x 兼容形状库（实测 1,521,144 B / 193 KB gz、719 处 mxCellRenderer.registerShape ⇒ 733 个形状名，零外链零网络调用）：覆盖 arrows2/bpmn/archimate/er/sysml/ios 等 JS 实现图元；AWS/Azure/Cisco 的图标本体在 stencils.min.js。",
  },
  {
    id: "drawio-stencils",
    target: "js/stencils.min.js",
    note: "官方外部形状库（实测 3,914,246 B / 2.82 MB gz、202 套：AWS/Azure/Cisco/GCP/Office/rack/signs…，形状定义内联为 base64+deflate 并改写 mxStencilRegistry.loadStencil，零外链零网络调用）：自持后这类图不再是占位；因单趟要 2.82 MB，改由 urlParams.khStencils 按需加载。",
  },
  {
    id: "drawio-extensions",
    target: "js/extensions.min.js",
    fetched: false,
    body: STUB("App.loadScripts 硬性要求此文件存在，官方 4,855,543 B 是 ELK 自动布局/Tidy 样式整理/vsdx-graphml 导入/mermaid-plantuml 代码形状，只读预览不触达；且自带站点外链图标与字体引用，自持反而扩大出站面"),
    note: "自著 1 行桩（R-1051 实测口径：它是编辑器插件包而非形状库，不参与渲染）。",
  },
  {
    // 从刚落盘的 shapes-14-6-5.min.js 里导出「随帧启动就能画」的形状名，父页据此决定要不要再拉 2.82 MB 的 stencils。
    // 派生而不是手写名单：名单漂移会让 AWS/Azure 这类图悄悄画成占位（R-1053 就是踩在这个坑上）。
    id: "drawio-eager-shapes",
    target: "kh-eager-shapes.json",
    fetched: false,
    derive: () => {
      const src = readFileSync(join(OUT, "js/shapes-14-6-5.min.js"), "utf8");
      const names = [...new Set([...src.matchAll(/["'](mxgraph\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)/g)].map((m) => m[1]))].sort();
      if (names.length < 500) throw new Error(`kh-eager-shapes：只导出到 ${names.length} 个形状名，shapes-14-6-5 字节可疑，拒绝落盘`);
      return `${JSON.stringify(names)}\n`;
    },
    note: "自著派生清单：从 shapes-14-6-5.min.js 字节导出的 733 个 JS 注册形状名（21,648 B / 实测 4 KB gz），供 DrawioPreview 判定是否按需加载 stencils.min.js。",
  },
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function applyPatch(text, spec, label) {
  let out = text;
  const list = spec.patch?.(text) ?? [];
  for (const p of list) {
    const hits = out.split(p.re).length - 1;
    if (hits !== p.expect) throw new Error(`${label}：补丁命中 ${hits} 处 ≠ 约定 ${p.expect} 处（${String(p.re)}），拒绝落盘`);
    out = out.replace(p.re, p.to);
  }
  return spec.prefix ? spec.prefix + out : out;
}

async function download(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length === 0) throw new Error(`${url} -> 空响应`);
  return buf;
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const byId = new Map(lock.assets.map((a) => [a.id, a]));
let bad = 0, wrote = 0, pinned = 0;

for (const spec of SOURCES) {
  const target = join(OUT, spec.target);
  const entry = byId.get(spec.id);
  if (checkOnly) {
    if (!entry || entry.sha256 === "PENDING") { console.log(`MISS ${spec.id} 清单未钉`); bad++; continue; }
    if (!existsSync(target)) { console.log(`MISS ${spec.id} 未落盘：${spec.target}`); bad++; continue; }
    const buf = readFileSync(target);
    if (buf.length !== entry.bytes || sha256(buf) !== entry.sha256) {
      console.log(`MISS ${spec.id} 字节与清单不符（${buf.length}/${entry.bytes}）`);
      bad++;
      continue;
    }
    console.log(`OK   ${spec.id} ${buf.length} B sha=${entry.sha256.slice(0, 12)}…`);
    continue;
  }
  if (!doFetch) {
    console.error("需要 --fetch（官方字节只在本脚本里落地，构建期用 --check 校验）");
    process.exit(2);
  }
  let text;
  if (spec.fetched === false) {
    text = spec.derive ? spec.derive() : spec.body;
  } else {
    const raw = await download(`${ORIGIN}/${spec.target}`);
    text = applyPatch(raw.toString("utf8"), spec, spec.id);
    console.log(`PATCH ${spec.id} ${raw.length} B -> ${Buffer.byteLength(text)} B`);
  }
  const buf = Buffer.from(text, "utf8");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(`${target}.part`, buf);
  renameSync(`${target}.part`, target);
  wrote++;
  const next = {
    id: spec.id,
    version: "viewer.diagrams.net 现网（子集与补丁见 tools/build-drawio-subset.mjs）",
    license: "Apache-2.0",
    // target 相对 lock.targetDir（= apps/web/public/viewer-assets），拼成 `/viewer-assets/${target}` 就是运行时 URL。
    target: `drawio/${spec.target}`,
    bytes: buf.length,
    sha256: sha256(buf),
    note: spec.note,
    urls: spec.fetched === false ? [] : [`${ORIGIN}/${spec.target}`],
  };
  // 只有哈希变才算「需要重新钉」不够：注释（note）也进清单，改口径时要能落盘。
  if (!entry || entry.sha256 !== next.sha256 || entry.note !== next.note || entry.bytes !== next.bytes) pinned++;
  byId.set(spec.id, next);
  console.log(`WROTE ${spec.id} -> ${next.target} ${buf.length} B sha=${next.sha256.slice(0, 12)}…`);
}

if (pin && pinned > 0) {
  // 清单是全三期共用的资产台账：按 id 合并，别把 mermaid（T1）与后续切片的行冲掉。
  const all = new Map(lock.assets.map((a) => [a.id, a]));
  for (const s of SOURCES) all.set(s.id, byId.get(s.id));
  lock.assets = [...all.values()];
  lock.planned = (lock.planned ?? []).filter((p) => p.id !== "drawio");
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  console.log(`[drawio-subset] 已把 ${pinned} 条打完补丁的实测哈希写回 tools/viewer-assets.lock.json`);
}
if (bad > 0) {
  console.error(`[drawio-subset] ${bad} 条不合格`);
  process.exit(1);
}
console.log(`[drawio-subset] ${checkOnly ? "校验" : `落盘 ${wrote} 个文件`}完成：${OUT.replace(`${repo}/`, "")}`);
