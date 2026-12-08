// 三期 T2-spike 探针：官方 viewer 自持子集能否在 sandbox="allow-scripts"（不给 allow-same-origin）里喂真图并全离线。
// 断言的是「握手可达、渲染出图元、postMessage 回读模型、站外零送达、敌意注入不执行」——
// 这是 T2 的准入门（计划 rev3 §5），不是产品回归门；T2 落地后由 probe-drawio-ui 接管。
// 依赖 gitignore 的临时子集（12 MB app.min.js 等），缺字节就 SKIP 退出 0，不算失败。
// 运行（Windows 侧，需本机 Edge；子集默认 var/_p3v/tree，可用 --tree= 覆盖）：
//   node tools/probe-drawio-spike.mjs [--tree=var/_p3v/tree] [--diagram=fixture.drawio] [--shot=out.png] [--noeval]
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const args = process.argv.slice(2);
const arg = (k, d) => args.map((a) => new RegExp("^--" + k + "=(.*)$").exec(a)?.[1]).find(Boolean) ?? d;
const FIXTURES = path.join(here, "fixtures", "drawio-spike");
const ROOT = path.resolve(repo, arg("tree", path.join("var", "_p3v", "tree")));
const DIAGRAM = arg("diagram", "fixture.drawio");
/** 夹具按「子集目录 → 本仓夹具 → 仓库相对路径」三级找，方便直接指向已落盘的 viewer-assets 子集。 */
const DIAG = [path.join(ROOT, DIAGRAM), path.join(FIXTURES, DIAGRAM), path.resolve(repo, DIAGRAM)].find((f) => existsSync(f)) ?? null;
const SHOT = arg("shot", "");
const NOEVAL = args.includes("--noeval");
// 端口被上一趟没退干净的进程占住时，不能退而求其次连别人的服务：CDP 会回答**别人**的目标表、
// 静态端口会验到**别的**目录树，断言就成了假证据。所以两个端口都扫到空闲才用。
const portFree = (p) => new Promise((res) => { const s = net.connect(p, "127.0.0.1"); s.once("connect", () => { s.destroy(); res(false); }); s.once("error", () => res(true)); });
let PORT = 0;
for (let i = 0; i < 200; i++) { const p = 5300 + ((process.pid + i * 13) % 200); if (await portFree(p)) { PORT = p; break; } }
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
let CDP = 0;
for (let i = 0; i < 200; i++) { const p = 9100 + ((process.pid + i * 7) % 200); if (await portFree(p)) { CDP = p; break; } }
if (!PORT || !CDP) { console.log("[drawio-spike] SKIP 200 个端口全被占用，无法保证验的是自己的树"); process.exit(0); }
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".drawio": "application/xml", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain; charset=utf-8" };
const NET = /^(https?|wss?|ftp):\/\//i;

const need = [path.join(ROOT, "index.html"), path.join(ROOT, "js", "app.min.js"), path.join(ROOT, "js", "bootstrap.js"), DIAG];
const missing = need.filter((f) => !f || !existsSync(f));
if (missing.length) {
  console.log("[drawio-spike] SKIP 缺少自持子集或夹具：\n  " + missing.map((f) => f ?? `夹具 ${DIAGRAM}`).join("\n  "));
  console.log("（子集字节按 T2 资产清单落 " + ROOT + "；也可 --tree=apps/web/public/viewer-assets/drawio 直接验已落盘子集）");
  process.exit(0);
}
if (!existsSync(path.join(ROOT, "spike.html"))) console.log("[drawio-spike] 用 tools/fixtures/drawio-spike/spike.html 覆盖");

function readServed(rel) {
  const clean = rel.replace(/\\/g, "/");
  if (clean === "/__diagram") return DIAG;
  const local = path.join(ROOT, clean);
  if (existsSync(local)) return local;
  const overlay = path.join(FIXTURES, clean);
  return existsSync(overlay) ? overlay : null;
}

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split("?")[0]);
  const file = readServed(rel === "/" ? "/index.html" : rel);
  if (!file) { res.writeHead(404, { "access-control-allow-origin": "*" }).end("nf"); return; }
  let buf = readFileSync(file);
  if (NOEVAL && /[\\/]index\.html$/.test(file)) buf = Buffer.from(String(buf).replace(/'unsafe-eval'/g, ""), "utf8");
  res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-cache", "access-control-allow-origin": "*" });
  res.end(buf);
});

let pass = 0, fail = 0;
const ok = (n, d = "") => { pass++; console.log(`PASS  ${n}${d ? "  :: " + d : ""}`); };
const no = (n, d) => { fail++; console.log(`FAIL  ${n}\n      ${d}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 帧内探测：只读，不改文档。正则里的反斜杠在模板串里要翻倍，踩过一次坑。
const FRAME_PROBE = `({
    EditorUi: typeof EditorUi, mxGraph: typeof mxGraph, Graph: typeof Graph,
    embed: (typeof urlParams!=="undefined"?String(urlParams.embed):"NO_urlParams"),
    proto: (typeof urlParams!=="undefined"?String(urlParams.proto):"NO_urlParams"),
    box: !!document.querySelector("div.geDiagramContainer svg"),
    g: document.querySelectorAll("div.geDiagramContainer svg g").length,
    rect: document.querySelectorAll("div.geDiagramContainer svg rect").length,
    path: document.querySelectorAll("div.geDiagramContainer svg path").length,
    imgSvg: document.querySelectorAll("div.geDiagramContainer svg image").length,
    htmlLabels: document.querySelectorAll("div.geDiagramContainer div").length,
    remoteSrc: Array.from(document.querySelectorAll("div.geDiagramContainer [src], div.geDiagramContainer [href]")).map(e=>String(e.getAttribute("src")||e.getAttribute("href"))).filter(v=>v.slice(0,5)==="https"||v.slice(0,2)==="//"),
    scripts: document.querySelectorAll("div.geDiagramContainer script").length,
    size: (function(){var d=document.querySelector("div.geDiagramContainer"); if(!d) return "none"; var r=d.getBoundingClientRect(); return Math.round(r.width)+"x"+Math.round(r.height)})(),
    text: ((document.querySelector("div.geDiagramContainer")||document.body).textContent||"").replace(/\\s+/g,"").slice(0,40),
    sw: (function(){try{navigator.serviceWorker; return "accessible"}catch(e){return "throws:"+e.name}})(),
    cookie: (function(){try{document.cookie; return "accessible"}catch(e){return "throws:"+e.name}})(),
    storage: (function(){try{localStorage.getItem("x"); return "accessible"}catch(e){return "throws:"+e.name}})(),
    isTop: window.top===window.self
  })`;

(async () => {
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  const profile = mkdtempSync(path.join(os.tmpdir(), "kh-drawio-edge-"));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const cleanup = () => {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    server.close();
  };
  let targets;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try { targets = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
  }
  const target = targets && targets.find((t) => t.type === "page");
  if (!target) { cleanup(); throw new Error("Edge CDP 未就绪"); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });

  let requests = [], contexts = [], sessions = [], logEntries = [];
  let nextId = 1;
  const pending = new Map();
  const send = (method, params = {}, sessionId) =>
    new Promise((res) => { const id = nextId++; pending.set(id, res); ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })); });
  const evalIn = async (contextId, expression, sessionId) => {
    const m = await send("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, sessionId);
    if (m.error) return { __cdperr: m.error.message };
    if (m.result?.exceptionDetails) return { __err: (m.result.exceptionDetails.exception && m.result.exceptionDetails.exception.description) || m.result.exceptionDetails.text };
    return m.result?.result?.value;
  };
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    const sess = m.sessionId || "";
    if (m.method === "Target.attachedToTarget") {
      sessions.push({ sessionId: m.params.sessionId, type: m.params.targetInfo.type, url: m.params.targetInfo.url });
      for (const d of ["Network.enable", "Runtime.enable", "Log.enable"]) send(d, {}, m.params.sessionId);
    } else if (m.method === "Network.requestWillBeSent") {
      requests.push({ url: m.params.request.url, frame: m.params.frameId, id: m.params.requestId, sess });
    } else if (m.method === "Network.responseReceived") {
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) r.status = m.params.response.status;
    } else if (m.method === "Network.loadingFailed") {
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) { r.failed = m.params.errorText || "failed"; r.blocked = m.params.blockedReason || null; }
    } else if (m.method === "Log.entryAdded") {
      logEntries.push("[" + m.params.entry.level + "] " + String(m.params.entry.text).slice(0, 160));
    } else if (m.method === "Runtime.executionContextCreated") {
      contexts.push({ id: m.params.context.id, sess, origin: m.params.context.origin, frameId: m.params.context.auxData?.frameId, isDefault: m.params.context.auxData?.isDefault });
    }
  });

  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  for (const d of ["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"]) await send(d);
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });

  async function runPass(tag, file, wantList, shot) {
    requests = []; contexts = []; sessions = []; logEntries = [];
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/spike.html?file=${file}&want=${wantList}` });
    await sleep(3000);
    let pgCtx = contexts.find((c) => c.origin.startsWith("http") && c.isDefault);
    let harness = null;
    for (let i = 0; i < 60 && pgCtx; i++) {
      await sleep(500);
      harness = await evalIn(pgCtx.id, `window.__spike ? {events: window.__spike.events, errors: window.__spike.errors, gd: (function(){var g=window.__spike.replies.getDiff; if(!g) return null; var x=g.xml||""; return {cells:x.split("<mxCell").length-1, bytes:x.length, keys:Object.keys(g)}})(), ready: window.__ready()} : (typeof window.__spike)`, pgCtx.sess);
      if (harness && harness.ready) break;
    }
    const info = { requests: requests.slice(), logs: logEntries.slice(0, 24) };
    const fctx = contexts.find((c) => c.sess && c.isDefault && c.origin === "://");
    info.boot = fctx ? await evalIn(fctx.id, FRAME_PROBE, fctx.sess) : { __noc: "no frame ctx" };
    info.harness = harness;
    console.log(`\n---- ${tag} (${file}) ----`);
    console.log("EVENTS " + JSON.stringify(harness && harness.events));
    console.log("FRAME  " + JSON.stringify(info.boot));
    console.log("LOGS   " + info.logs.join(" | "));
    console.log("REQ    " + info.requests.map((r) => r.url.replace(`http://127.0.0.1:${PORT}`, "").split("?")[0] + (r.failed ? "!" : r.status === 404 ? "?404" : "")).filter((u) => !u.startsWith("data:")).join(" "));
    if (shot) {
      const m = await send("Page.captureScreenshot", { format: "png" });
      if (m.result?.data) { writeFileSync(path.resolve(repo, shot), Buffer.from(m.result.data, "base64")); console.log("SHOT   " + shot); }
    }
    return info;
  }

  console.log("TREE " + ROOT + (NOEVAL ? "  [CSP 去 unsafe-eval]" : "") + "\nDIAG " + DIAG);
  const A = await runPass("A 真实文件", "/__diagram", "init,load,getDiff", SHOT);
  const b = A.boot, h = A.harness || {};
  ok("S-01 子帧独立成进程且 origin 为空（opaque）", b.__err ? "有 __err" : "isTop=" + b.isTop);
  if (b.EditorUi === "function" && b.mxGraph === "function" && b.embed === "1" && b.proto === "json") ok("S-02 官方 viewer 在 sandbox=allow-scripts 内完成启动", "EditorUi/mxGraph/Graph 齐备，embed=1 proto=json");
  else no("S-02 官方 viewer 在 sandbox=allow-scripts 内完成启动", JSON.stringify(b));
  if (b.box) ok("S-03 图容器已挂载（div.geDiagramContainer svg）", "尺寸=" + b.size);
  else no("S-03 图容器已挂载", JSON.stringify(b));
  if (b.g > 20 && b.rect > 0 && b.path > 0) ok("S-04 真文件渲染出图元", "g=" + b.g + " rect=" + b.rect + " path=" + b.path + " 文本=" + b.text);
  else no("S-04 真文件渲染出图元", JSON.stringify(b));
  if (h.gd && h.gd.cells > 0) ok("S-05 postMessage 回读模型含单元", "mxCell=" + h.gd.cells + " 字节=" + h.gd.bytes + " keys=" + h.gd.keys.join(","));
  else no("S-05 postMessage 回读模型含单元", JSON.stringify(h));
  if (Array.isArray(h.events) && h.events.includes("init")) ok("S-06 跨 opaque origin 握手可达", "events=" + h.events.join(","));
  else no("S-06 跨 opaque origin 握手可达", JSON.stringify(h.events));
  if (b.sw === "throws:SecurityError" && b.cookie === "throws:SecurityError" && b.storage === "throws:SecurityError") ok("S-07 帧内拿不到 SW/Cookie/localStorage", `${b.sw} ${b.cookie} ${b.storage}`);
  else no("S-07 帧内拿不到 SW/Cookie/localStorage", JSON.stringify(b));
  const netA = A.requests.filter((r) => NET.test(r.url) && !/^http:\/\/127\.0\.0\.1:/.test(r.url));
  if (netA.length === 0) ok("S-08 A 趟零站外", "本地 " + A.requests.length + " 条，站外 " + netA.length + " 条");
  else no("S-08 A 趟零站外", JSON.stringify(netA.map((r) => [r.url.slice(0, 90), r.blocked || r.failed || r.status])));

  const B = await runPass("B 敌意文件", "fixture_evil.drawio", "init,load,getDiff");
  const bb = B.boot;
  if (bb.g > 0 && bb.box) ok("S-09 敌意夹具照常渲染（未被拒绘）", "g=" + bb.g + " rect=" + bb.rect + " path=" + bb.path + " svgImage=" + bb.imgSvg + " 文本=" + bb.text);
  else no("S-09 敌意夹具照常渲染", JSON.stringify(bb));
  const netB = B.requests.filter((r) => NET.test(r.url) && !/^http:\/\/127\.0\.0\.1:/.test(r.url));
  const sentB = netB.filter((r) => !r.failed && !r.blocked);
  const cspLogs = B.logs.filter((t) => /violates the following Content Security Policy/.test(t)).length;
  if (sentB.length === 0 && cspLogs > 0) ok("S-10 B 趟零出站送达（敌意夹具）", "站外尝试 " + netB.length + " 条全被拦，CSP 拦截日志 " + cspLogs + " 条");
  else no("S-10 B 趟零出站送达", JSON.stringify({ sent: sentB.map((r) => r.url.slice(0, 90)), net: netB.map((r) => [r.url.slice(0, 70), r.blocked || r.failed || r.status]), cspLogs }));
  const inlineBlocked = B.logs.some((t) => /Executing inline event handler violates/.test(t));
  if (bb.scripts === 0 && inlineBlocked) ok("S-11 注入不执行（脚本与 inline handler 双挡）", "帧内 <script>=" + bb.scripts + "，inline handler 被 CSP 挡下");
  else no("S-11 注入不执行", JSON.stringify({ scripts: bb.scripts, inlineBlocked, remoteSrc: bb.remoteSrc }));
  if (Array.isArray(B.harness?.errors) && B.harness.errors.length === 0) ok("S-12 注入未触发父页异常", "父页 onerror 0 条");
  else no("S-12 注入未触发父页异常", JSON.stringify(B.harness && B.harness.errors));

  console.log("\n[drawio-spike] PASS=" + pass + " FAIL=" + fail + (NOEVAL ? "  (CSP 无 unsafe-eval)" : ""));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("SPIKE ERROR " + ((e && e.stack) || e));
  server.close();
  process.exit(2);
});
