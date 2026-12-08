// 三期 T3a 三维 mesh 预览探针：真产品路径（登录 → 上传 GLB/OBJ/STL/PLY → Workbench 阅读区 → 本地 WebGL 舞台）。
// 断言的是「四种 mesh 都画出网格节点、引擎 chunk 只在开三维页时才拉、单页传输在计划 §4 预算内、
// 体积门不下载、无 WebGL 与假文件都降级、卸载后 WebGL 上下文释放、全程站外 0 条」。
// Windows 侧运行：node tools/probe-3d-ui.mjs [webBase]
// 前置：WSL 内 API :4000 与 worker 在跑；Windows 侧 tools/serve-web.mjs :5173 指向新构建的 dist。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { fakeGlb, glbBytes, objBytes, plyBytes, stlBytes } from "./fixtures/mesh/build.mjs";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const OFFSITE = "kh-offsite.invalid";
const TRANSFER_BUDGET = 512 * 1024; // 计划 §4：3D mesh 单页按需传输 ≤ 0.5 MB
const ASSETS = fileURLToPath(new URL("../apps/web/dist/assets", import.meta.url));
if (!existsSync(ASSETS)) { console.error(`缺构建产物 ${ASSETS}，先在 apps/web 里 vite build`); process.exit(2); }

/**
 * 三维引擎 chunk 的识别按 vite 的命名规律（chunk 名取自模块文件名：model / occt / *Loader / OrbitControls …），
 * 不写死哈希：哈希每次构建都变，写死的名单过一趟构建就退化成「什么都没匹配到」的假通过。
 * 引擎图里还有两个哈希名 chunk（file-viewer 核心与共享块），它们与入口 chunk 同名形制，认不出来——
 * 所以「引擎只在开三维页时才付字节」这条用两趟 JS 字节差来断言（E-01 对照页、E-04 三维页）。
 */
const RE_ENGINE = /\/assets\/(?:model|occt|OrbitControls|BufferGeometryUtils|fflate\.module|MeshoptDecoder|[A-Za-z0-9]+Loader|KTX2|basis)-[A-Za-z0-9_-]+\.js/;
const engineOnDisk = readdirSync(ASSETS).filter((f) => f.endsWith(".js") && RE_ENGINE.test(`/assets/${f}`));
console.log(`INFO 盘上引擎 chunk ${engineOnDisk.length} 个：${engineOnDisk.slice(0, 8).join(" ")}${engineOnDisk.length > 8 ? " …" : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (n, d = "") => { pass++; console.log(`PASS  ${n}${d ? `  :: ${d}` : ""}`); };
const no = (n, d) => { fail++; console.log(`FAIL  ${n}\n      ${d}`); };
setTimeout(() => { console.error("[probe-3d-ui] watchdog 480s"); process.exit(2); }, 480_000).unref();

// 端口被上一趟残留进程占住时不能连别人的服务：CDP 会回答**别人**的目标表，断言就成了假证据。
const portFree = (p) => new Promise((res) => { const s = net.connect(p, "127.0.0.1"); s.once("connect", () => { s.destroy(); res(false); }); s.once("error", () => res(true)); });
let CDP = 0;
for (let i = 0; i < 200; i++) { const p = 9400 + ((process.pid * 3 + i * 7) % 200); if (await portFree(p)) { CDP = p; break; } }
if (!CDP) { console.log("[probe-3d-ui] SKIP 200 个 CDP 端口全被占用"); process.exit(0); }

// ---- 夹具与会话 ----
const dir = mkdtempSync(join(tmpdir(), "kh-3d-ui-"));
const files = {
  glb: ["probe_glb.glb", Buffer.from(glbBytes())],
  obj: ["probe_obj.obj", Buffer.from(objBytes())],
  stl: ["probe_stl.stl", Buffer.from(stlBytes(12))],
  ply: ["probe_ply.ply", Buffer.from(plyBytes())],
  fake: ["probe_fake.glb", Buffer.from(fakeGlb())],
};
for (const [name, [label, buf]] of Object.entries(files)) writeFileSync(join(dir, label), buf);
console.log("INFO 夹具字节 " + Object.entries(files).map(([k, [l, b]]) => `${k}=${b.length}`).join(" "));

const loginRes = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
if (!loginRes.ok) { console.error(`登录失败 ${loginRes.status}（API/serve-web 是否在跑？）`); process.exit(2); }
const cookies = loginRes.headers.getSetCookie?.() ?? [];
const jar = cookies.map((c) => c.split(";")[0]).join("; ");
const csrf = cookies.map((c) => /kh_csrf=([^;]+)/.exec(c)?.[1]).find(Boolean) ?? "";
const spaceId = (await (await fetch(`${base}/spaces`, { headers: { cookie: jar } })).json())[0].id;

const made = [];
async function upload(label, buf, mime) {
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mime ?? "application/octet-stream" }), label);
  form.append("spaceId", spaceId);
  // 三维 mesh 没有正文抽取器，走 F-11 的 description-only 路径：不写说明，API 会 400。
  form.append("description", `T3a 探针夹具 ${label}：一个手工构造的最小模型，仅用于验证离线三维预览链路。`);
  const r = await fetch(`${base}/uploads`, { method: "POST", headers: { cookie: jar, "x-csrf-token": csrf }, body: form });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.pageId) throw new Error(`${label} 上传失败 ${r.status} ${JSON.stringify(b).slice(0, 160)}`);
  made.push(b.pageId);
  return b.pageId;
}
const pages = {};
for (const [key, [label, buf]] of Object.entries(files)) pages[key] = await upload(label, buf, key === "glb" ? "model/gltf-binary" : undefined);
const textPage = await upload("probe_plain.txt", Buffer.from("三维预览探针对照页：这页没有三维引擎字节。\n".repeat(30)), "text/plain");
console.log("INFO 页 id " + Object.entries(pages).map(([k, v]) => `${k}=${v.slice(0, 13)}`).join(" ") + ` ctrl=${textPage.slice(0, 13)}`);

// ---- 浏览器内注入脚本：GL 上下文账本 + 两条降级开关 ----
// nogl：把 webgl 上下文换成 null，走「引擎起不来」那条产品分支；
// fakeSize：只改 /pages 响应里的 objects[].size，用来打体积门——不上传 130 MB 也能验到同一段判定。
const INIT_SCRIPT = `(() => {
  const q = new URLSearchParams(location.search);
  window.__gl = { created: 0, contexts: [] };
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const ctx = orig.call(this, type, ...rest);
    if ((type === "webgl2" || type === "webgl") && ctx) { window.__gl.created++; window.__gl.contexts.push(ctx); }
    return ctx;
  };
  window.__gl.orig = orig;
  if (q.get("nogl") === "1") {
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      if (type === "webgl2" || type === "webgl") return null;
      return orig.call(this, type, ...rest);
    };
  }
  const size = Number(q.get("fakeSize") || 0);
  if (size > 0) {
    const of = window.fetch;
    window.fetch = async function (input, init) {
      const res = await of.call(this, input, init);
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (!/\\/pages\\/[0-9a-f-]+(\\?|$)/.test(url)) return res;
      try {
        const body = await res.clone().json();
        const objs = body && body.objects;
        if (Array.isArray(objs)) for (const o of objs) o.size = size;
        return new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch { return res; }
    };
  }
  window.__errs = [];
  addEventListener("error", (e) => window.__errs.push(String(e.message || e.type).slice(0, 120)));
  addEventListener("unhandledrejection", (e) => window.__errs.push("rej:" + String((e.reason && e.reason.message) || e.reason).slice(0, 120)));
})()`;

const MESH_PROBE = `({
  shell: (function(){var s=document.querySelector("section.mesh-preview"); if(!s) return null;
    var body=document.querySelector(".reader-body"); var cs=body?getComputedStyle(body):null;
    return {fallback:s.dataset.meshFallback, mode:s.dataset.meshMode, ready:s.dataset.meshReady, theme:s.dataset.viewerTheme,
            hostH:(s.querySelector(".mesh-host")||{clientHeight:0}).clientHeight,
            vh:window.innerHeight, bodyPad:cs?cs.padding:"",
            hint:(s.querySelector(".mesh-head .hint")||{}).textContent};})(),
  canvas: (function(){var c=document.querySelector(".mesh-host canvas"); if(!c) return null;
    var r=c.getBoundingClientRect(); return {w:Math.round(r.width),h:Math.round(r.height),bw:c.width,bh:c.height};})(),
  stage: (function(){var r=document.querySelector(".model-viewer"); if(!r) return null;
    return {mesh:r.dataset.modelMeshCount,status:r.dataset.modelStatus,fmt:r.dataset.modelFormat,theme:r.dataset.modelTheme,
            btns:r.querySelectorAll(".model-actions button").length,meta:(r.querySelector(".model-meta")||{}).textContent};})(),
  gl: (function(){var g=window.__gl||{contexts:[]}; return {created:g.created,total:g.contexts.length,
        live:g.contexts.filter(function(c){return !c.isContextLost()}).length};})(),
  errs: (window.__errs||[]).slice(0,6),
  url: location.pathname,
  h1: (document.querySelector(".reader-head h1")||{}).textContent||null
})`;

const profile = mkdtempSync(join(tmpdir(), "kh-3d-ui-edge-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", "--no-first-run", `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let requests = [];
let logs = [];
let nextId = 1;
const pending = new Map();

function cleanup() {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.on("exit", cleanup);

try {
  let targets;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    try { targets = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
  }
  const target = targets && targets.find((t) => t.type === "page");
  if (!target) throw new Error("Edge CDP 未就绪");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });
  const send = (method, params = {}) => new Promise((res) => { const id = nextId++; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evalIn = async (expression) => {
    const m = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (m.error) return { __cdperr: m.error.message };
    if (m.result?.exceptionDetails) return { __err: (m.result.exceptionDetails.exception && m.result.exceptionDetails.exception.description) || m.result.exceptionDetails.text };
    return m.result?.result?.value;
  };
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === "Network.requestWillBeSent") requests.push({ url: m.params.request.url, id: m.params.requestId });
    else if (m.method === "Network.loadingFinished") { const r = requests.find((x) => x.id === m.params.requestId); if (r) r.bytes = m.params.encodedDataLength; }
    else if (m.method === "Network.responseReceived") { const r = requests.find((x) => x.id === m.params.requestId); if (r) r.status = m.params.response.status; }
    else if (m.method === "Log.entryAdded") logs.push(`[${m.params.entry.level}] ` + String(m.params.entry.text).slice(0, 160));
  });
  for (const d of ["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"]) await send(d);
  // 浏览器里没有会话：Node 侧登录拿到的 cookie 要显式种进 Edge，否则应用跳 /login，整趟断言都是空的。
  const host = new URL(base).hostname;
  for (const raw of cookies.map((c) => c.split(";")[0])) {
    const eq = raw.indexOf("=");
    if (eq < 1) continue;
    await send("Network.setCookie", { name: raw.slice(0, eq), value: raw.slice(eq + 1), domain: host, path: "/" });
  }
  await send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1100, deviceScaleFactor: 1, mobile: false });

  async function open(path, want, timeout = 60, ignoreCache = false) {
    requests = [];
    logs = [];
    await send("Page.navigate", { url: `${base}${path}`, ignoreCache });
    let shot = null;
    for (let i = 0; i < timeout; i++) {
      await sleep(1000);
      shot = await evalIn(MESH_PROBE);
      // h1 是「这页真的打开了」的证据：没登录时应用会跳 /login，那时 shell 也是 null，断言就成了假通过。
      if (shot && shot.h1 && (!want || want(shot))) return shot;
    }
    return shot;
  }
  const offsite = () => requests.filter((r) => /^https?:\/\//i.test(r.url) && !r.url.startsWith(base) && !/^http:\/\/127\.0\.0\.1/.test(r.url));
  const notFound = () => requests.filter((r) => r.status === 404).map((r) => r.url.replace(base, ""));
  const chunkBytes = (re) => requests.filter((r) => re.test(r.url)).reduce((a, r) => a + (r.bytes ?? 0), 0);
  const engine = () => requests.filter((r) => RE_ENGINE.test(r.url));
  const jsBytes = () => requests.filter((r) => /\/assets\/.*\.js(\?|$)/.test(r.url)).reduce((a, r) => a + (r.bytes ?? 0), 0);

  // ---- 对照组：普通文本页不得带进三维引擎字节 ----
  // 两趟都冷缓存：只有这样才能把「三维页相对普通页多付的 JS 字节」当成引擎增量，而不是被 HTTP 缓存抹平。
  const ctrl = await open(`/pages/${textPage}`, (s) => s.shell === null, 60, true);
  const ctrlEngine = engine().length;
  await sleep(4000); // 等首屏 chunk 全部落地再取字节，否则把「还没请求」当成「不需要请求」
  const ctrlJs = jsBytes();
  ctrlEngine === 0 && ctrlJs < TRANSFER_BUDGET
    ? ok("E-01 非三维页不加载任何三维引擎 chunk", `本趟 ${requests.length} 条请求，命名可辨的三维 chunk ${ctrlEngine} 条，JS 共 ${(ctrlJs / 1024).toFixed(0)} KB`)
    : no("E-01 非三维页不加载任何三维引擎 chunk", JSON.stringify({ engine: engine().map((r) => r.url.replace(base, "")), js: ctrlJs }));

  // ---- GLB：贴图内嵌，渲染不应产生任何额外请求 ----
  const g = await open(`/pages/${pages.glb}`, (s) => s.stage && s.stage.mesh !== undefined, 90, true);
  await sleep(3000);
  const gs = g?.shell ?? {};
  if (g?.stage && Number(g.stage.mesh) > 0 && g.canvas && g.canvas.bw > 0) ok("E-02 GLB 起舞台并画出网格节点", `mesh=${g.stage.mesh} status=${g.stage.status} fmt=${g.stage.fmt} 按钮=${g.stage.btns} 元信息=${g.stage.meta}`);
  else no("E-02 GLB 起舞台并画出网格节点", JSON.stringify(g));
  if (gs.fallback === "none" && gs.ready === "1" && gs.hostH >= Math.round(Number(gs.vh) * 0.6) && gs.bodyPad === "0px" && g.canvas && g.canvas.w > 200) ok("E-03 预览满幅：舞台 ≥60vh、正文卡零内边距、画布铺满", `host=${gs.hostH}px vh=${gs.vh} pad=${gs.bodyPad} canvas=${g.canvas.w}x${g.canvas.h} css=${g.canvas.bw}x${g.canvas.bh}`);
  else no("E-03 预览满幅：舞台 ≥60vh、正文卡零内边距、画布铺满", JSON.stringify({ shell: gs, canvas: g?.canvas }));
  const gEngine = engine();
  const gNamed = chunkBytes(RE_ENGINE);
  const gAll = jsBytes();
  const gDelta = gAll - ctrlJs; // 相对对照页多付的 JS 字节＝这一页真正按需加载的引擎图（含哈希名 chunk）
  gEngine.length >= 1 && gDelta <= TRANSFER_BUDGET
    ? ok("E-04 三维引擎按需增量在 §4 预算内", `增量 ${(gDelta / 1024).toFixed(0)} KB（命名可辨 ${gEngine.length} 个 ${(gNamed / 1024).toFixed(0)} KB）/ 预算 ${(TRANSFER_BUDGET / 1024).toFixed(0)} KB，本页 JS 合计 ${(gAll / 1024).toFixed(0)} KB`)
    : no("E-04 三维引擎按需增量在 §4 预算内", JSON.stringify({ n: gEngine.length, named: gNamed, all: gAll, ctrl: ctrlJs }));
  const gOff = offsite();
  gOff.length === 0 && notFound().length === 0
    ? ok("E-05 GLB 趟站外 0 条且无 404 资产", `本趟 ${requests.length} 条，贴图内嵌未外链`)
    : no("E-05 GLB 趟站外 0 条且无 404 资产", JSON.stringify({ off: gOff.slice(0, 4).map((r) => r.url.slice(0, 80)), nf: notFound() }));
  if (gs.theme === "light" || gs.theme === "dark") ok("E-06 主题接到引擎钩子", `data-viewer-theme=${gs.theme} 舞台=${g.stage?.theme}`);
  else no("E-06 主题接到引擎钩子", JSON.stringify(gs));
  if ((g.errs ?? []).length === 0) ok("E-07 GLB 渲染无未捕获异常", `errs=${JSON.stringify(g.errs ?? [])}`);
  else no("E-07 GLB 渲染无未捕获异常", JSON.stringify(g.errs));

  // ---- OBJ：外部材质表不许被请求 ----
  const o = await open(`/pages/${pages.obj}`, (s) => s.stage && Number(s.stage.mesh) > 0);
  const oMt = requests.filter((r) => /\.mtl$|probe-offsite/i.test(r.url));
  o?.stage && Number(o.stage.mesh) > 0 && oMt.length === 0 && offsite().length === 0
    ? ok("E-08 OBJ 出图且未请求外部材质表", `mesh=${o.stage.mesh} mtl 请求=${oMt.length} 站外=${offsite().length}`)
    : no("E-08 OBJ 出图且未请求外部材质表", JSON.stringify({ stage: o?.stage, mt: oMt.map((r) => r.url), off: offsite().slice(0, 3).map((r) => r.url) }));

  // ---- 12 MB 二进制 STL ----
  const s12 = await open(`/pages/${pages.stl}`, (s) => s.stage && Number(s.stage.mesh) > 0, 90);
  s12?.stage && Number(s12.stage.mesh) > 0 && offsite().length === 0
    ? ok("E-09 12 MB STL 解析出图", `mesh=${s12.stage.mesh} 状态=${s12.stage.status} 元信息=${s12.stage.meta}`)
    : no("E-09 12 MB STL 解析出图", JSON.stringify(s12));

  // ---- PLY（带面片）----
  const p = await open(`/pages/${pages.ply}`, (s) => s.stage && Number(s.stage.mesh) > 0);
  p?.stage && Number(p.stage.mesh) > 0 ? ok("E-10 PLY 面片出图", `mesh=${p.stage.mesh} fmt=${p.stage.fmt}`) : no("E-10 PLY 面片出图", JSON.stringify(p));

  // ---- 体积门：只改元数据里的 size，验证「不下载」而不是「下载后丢弃」 ----
  const huge = await open(`/pages/${pages.glb}?fakeSize=${70 * 1024 * 1024}`, (s) => s.shell?.fallback === "huge");
  const hugeDl = requests.filter((r) => /\/download/.test(r.url));
  huge?.shell?.fallback === "huge" && hugeDl.length === 0
    ? ok("E-11 声明 > 64 MB 走元数据降级且不发起下载", `fallback=${huge.shell.fallback} 下载请求=${hugeDl.length} 提示=${huge.shell.hint}`)
    : no("E-11 声明 > 64 MB 走元数据降级且不发起下载", JSON.stringify({ shell: huge?.shell, dl: hugeDl.map((r) => r.url) }));
  const over = await open(`/pages/${pages.glb}?fakeSize=${130 * 1024 * 1024}`, (s) => s.shell?.fallback === "oversize");
  over?.shell?.fallback === "oversize" && requests.filter((r) => /\/download/.test(r.url)).length === 0
    ? ok("E-12 声明 > 100 MB 直接降级", `fallback=${over.shell.fallback} 提示=${over.shell.hint}`)
    : no("E-12 声明 > 100 MB 直接降级", JSON.stringify(over?.shell));

  // ---- 假 GLB：头对不上扩展名 ----
  const fake = await open(`/pages/${pages.fake}`, (s) => s.shell && s.shell.fallback !== "none");
  fake?.shell?.fallback === "format" && (fake.gl?.total ?? 0) === 0
    ? ok("E-13 假 GLB 判为格式不符，未起 WebGL", `fallback=${fake.shell.fallback} GL 上下文=${fake.gl?.total}`)
    : no("E-13 假 GLB 判为格式不符，未起 WebGL", JSON.stringify(fake));

  // ---- 无 WebGL 环境：降级为 Canvas2D 轻量预览（three r187 只支持 WebGL2），页面不得抛错 ----
  const nogl = await open(`/pages/${pages.glb}?nogl=1`, (s) => s.shell && (s.shell.mode === "canvas2d" || s.shell.fallback !== "none"), 90);
  nogl?.shell?.mode === "canvas2d" && nogl.shell.fallback === "none" && nogl.shell.ready === "1" && (nogl.errs ?? []).length === 0
    ? ok("E-14 无 WebGL2 时降级为 Canvas2D 轻量预览且不抛错", `mode=${nogl.shell.mode} 提示=${nogl.shell.hint}`)
    : no("E-14 无 WebGL2 时降级为 Canvas2D 轻量预览且不抛错", JSON.stringify(nogl));

  // ---- 卸载后 WebGL 上下文必须释放（浏览器对上下文数量有硬上限）----
  await open(`/pages/${pages.glb}`, (s) => s.stage && Number(s.stage.mesh) > 0);
  const before = await evalIn(MESH_PROBE);
  const switched = await evalIn(`(function(){
      var btn = Array.from(document.querySelectorAll(".tree-row")).filter(function(b){return /probe_obj/i.test(b.textContent)})[0];
      if (!btn) return "no-tree-btn"; btn.click(); return "clicked";
    })()`);
  let after = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    after = await evalIn(MESH_PROBE);
    if ((after?.stage ?? null) !== null && after.shell?.fallback === "none") break;
  }
  const gl = after?.gl ?? {};
  const bTotal = before?.gl?.total ?? 0;
  switched === "clicked" && bTotal >= 1 && (gl.total ?? 0) >= 2 && (gl.live ?? 99) <= 1
    ? ok("E-15 切页卸载后旧 WebGL 上下文已释放", `切换前累计 ${bTotal} 个，切换后累计 ${gl.total} 个、仍存活 ${gl.live} 个（当前页 1 个）`)
    : no("E-15 切页卸载后旧 WebGL 上下文已释放", JSON.stringify({ switched, before: before?.gl, gl, stage: after?.stage }));
  const tailOff = offsite();
  tailOff.length === 0 ? ok("E-16 全探针站外请求 0 条", `末趟 ${requests.length} 条全在 ${base}`) : no("E-16 全探针站外请求 0 条", tailOff.slice(0, 4).map((r) => r.url.slice(0, 90)).join(" | "));

  const warns = logs.filter((l) => l.startsWith("[error]") || /WebGL|CONTEXT_LOST/.test(l)).slice(0, 6);
  console.log("INFO 控制台 error/WebGL 行 " + (warns.length ? warns.join(" | ") : "无"));
  // 探针自己造的页要自己收掉（软删 + purge，与 drawio 探针同法），否则每次复跑都在语料里多留六页脏数据。
  let purged = 0;
  for (const id of made) {
    const r = await fetch(`${base}/pages/${id}`, { method: "DELETE", headers: { cookie: jar, "x-csrf-token": csrf } }).catch(() => null);
    if (r?.ok) purged++;
  }
  await fetch(`${base}/pages/bulk-purge`, {
    method: "POST",
    headers: { cookie: jar, "x-csrf-token": csrf, "content-type": "application/json" },
    body: JSON.stringify({ ids: made }),
  }).catch(() => {});
  console.log(`INFO 回收探针页 ${purged}/${made.length} 个（软删 + purge）`);
  console.log(`\n[probe-3d-ui] PASS=${pass} FAIL=${fail}  (OFFSITE=${OFFSITE})`);
  cleanup();
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.error("PROBE ERROR " + ((e && e.stack) || e));
  cleanup();
  process.exit(2);
}
