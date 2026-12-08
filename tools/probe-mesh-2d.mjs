// 三维预览的「无 WebGL2」兜底探针：旧手机只给 WebGL1（three r187 直接开 webgl2，起不来）时，
// 预览必须落到 mesh2d.ts 的 Canvas2D 轻量渲染，而不是只剩一行「不支持」。
// 断言：无 webgl2 / 全无 GL / 引擎开不出上下文这三种设备，都能画出非空像素、拖动会变图、
// 全程无未捕获异常；正常 WebGL2 设备仍走引擎（防兜底劫持）；2D 不支持的格式给出下载入口；切页后画布卸载。
// Windows 侧运行：node tools/probe-mesh-2d.mjs [webBase]
// 前置：WSL 内 API :4000 与 worker 在跑；Windows 侧 tools/serve-web.mjs :5173 指向新构建的 dist。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { glbBytes } from "./fixtures/mesh/build.mjs";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const ASSETS = fileURLToPath(new URL("../apps/web/dist/assets", import.meta.url));
if (!existsSync(ASSETS)) { console.error(`缺构建产物 ${ASSETS}，先在 apps/web 里 vite build`); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (n, d = "") => { pass++; console.log(`PASS  ${n}${d ? `  :: ${d}` : ""}`); };
const no = (n, d) => { fail++; console.log(`FAIL  ${n}\n      ${d}`); };
setTimeout(() => { console.error("[probe-mesh-2d] watchdog 420s"); process.exit(2); }, 420_000).unref();

// 端口被上一趟残留进程占住时不能连别人的服务：CDP 会回答**别人**的目标表，断言就成了假证据。
const portFree = (p) => new Promise((res) => { const s = net.connect(p, "127.0.0.1"); s.once("connect", () => { s.destroy(); res(false); }); s.once("error", () => res(true)); });
let CDP = 0;
for (let i = 0; i < 200; i++) { const p = 9500 + ((process.pid * 5 + i * 11) % 200); if (await portFree(p)) { CDP = p; break; } }
if (!CDP) { console.log("[probe-mesh-2d] SKIP 200 个 CDP 端口全被占用"); process.exit(0); }

// ---- 夹具与会话（下载限流的登录重试照 probe-doc-rename 的口径）----
async function loginRetry() {
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${base}/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
    });
    if (r.ok) return r;
    if (r.status !== 429) throw new Error(`login ${r.status}`);
    const after = Number(r.headers.get("retry-after") ?? 0);
    await sleep(Math.max(1000, (Number.isFinite(after) ? after : 0) * 1000 + 500));
  }
  throw new Error("login 持续被限流");
}
const loginRes = await loginRetry();
const cookies = loginRes.headers.getSetCookie?.() ?? [];
const jar = cookies.map((c) => c.split(";")[0]).join("; ");
const csrf = cookies.map((c) => /kh_csrf=([^;]+)/.exec(c)?.[1]).find(Boolean) ?? "";
const spaceId = (await (await fetch(`${base}/spaces`, { headers: { cookie: jar } })).json())[0].id;

const dir = mkdtempSync(join(tmpdir(), "kh-mesh-2d-"));
const glbBuf = Buffer.from(glbBytes());
// VRML 在三维白名单里但没有 2D 解析器：无 WebGL2 的机器上应当给「下载原文件」而不是空白舞台。
const wrlBuf = Buffer.from("#VRML V2.0 utf8\nShape { geometry Box { size 1 1 1 } }\n");
writeFileSync(join(dir, "probe_glb.glb"), glbBuf);
writeFileSync(join(dir, "probe_box.wrl"), wrlBuf);

const made = [];
async function upload(label, buf, mime) {
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mime ?? "application/octet-stream" }), label);
  form.append("spaceId", spaceId);
  form.append("description", `mesh-2d 探针夹具 ${label}：验证无 WebGL2 时的 Canvas2D 兜底预览。`);
  const r = await fetch(`${base}/uploads`, { method: "POST", headers: { cookie: jar, "x-csrf-token": csrf }, body: form });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.pageId) throw new Error(`${label} 上传失败 ${r.status} ${JSON.stringify(b).slice(0, 160)}`);
  made.push(b.pageId);
  return b.pageId;
}
const glbPage = await upload("probe_glb.glb", glbBuf, "model/gltf-binary");
const wrlPage = await upload("probe_box.wrl", wrlBuf, "model/vrml");
const textPage = await upload("probe_2d_ctrl.txt", Buffer.from("mesh-2d 对照页：切页卸载用。\n".repeat(20)), "text/plain");
console.log(`INFO 页 id glb=${glbPage.slice(0, 13)} wrl=${wrlPage.slice(0, 13)} ctrl=${textPage.slice(0, 13)}`);

/**
 * gl=all   正常设备
 * gl=w2    只有 WebGL1（旧手机）
 * gl=w2once 有 WebGL2 但只允许探测那次成功——模拟「引擎自己开上下文失败」（上下文额度耗尽/驱动黑名单）
 * gl=none  连 WebGL1 都没有
 * 计数只看 webgl 类上下文的创建次数：w2/none 下必须为 0，说明根本没往引擎路上走。
 */
const INIT_SCRIPT = `(() => {
  const q = new URLSearchParams(location.search);
  const gl = q.get("gl") || "all";
  window.__gl = { created: 0, w2calls: 0 };
  const proto = HTMLCanvasElement.prototype;
  const orig = proto.getContext;
  proto.getContext = function (type, ...rest) {
    if (type === "webgl2" && gl === "w2") return null;
    if ((type === "webgl2" || type === "webgl") && gl === "none") return null;
    if (type === "webgl2" && gl === "w2once") { window.__gl.w2calls++; if (window.__gl.w2calls > 1) return null; }
    const ctx = orig.call(this, type, ...rest);
    if ((type === "webgl2" || type === "webgl") && ctx) window.__gl.created++;
    return ctx;
  };
  window.__errs = [];
  addEventListener("error", (e) => window.__errs.push(String(e.message || e.type).slice(0, 120)));
  addEventListener("unhandledrejection", (e) => window.__errs.push("rej:" + String((e.reason && e.reason.message) || e.reason).slice(0, 120)));
})()`;

const SNAP = `({
  h1: (document.querySelector(".reader-head h1")||{}).textContent||null,
  shell: (function(){var s=document.querySelector("section.mesh-preview"); if(!s) return null;
    var a=s.querySelector(".mesh-fallback a");
    return {mode:s.dataset.meshMode, fallback:s.dataset.meshFallback, ready:s.dataset.meshReady,
            hint:(s.querySelector(".mesh-head .hint")||{}).textContent,
            has2d:!!s.querySelector("canvas.mesh2d-canvas"),
            hasModel:!!s.querySelector(".model-viewer"),
            dl:a?{href:a.getAttribute("href"),text:a.textContent}:null};})(),
  px: (function(){var c=document.querySelector("canvas.mesh2d-canvas"); if(!c) return null;
    var g=c.getContext("2d"); if(!g) return {err:"no2d"};
    var d; try { d=g.getImageData(0,0,c.width,c.height).data; } catch(e) { return {err:String(e)}; }
    var bg=((d[0]<<16)|(d[1]<<8)|d[2]), diff=0, h=0, minx=1e9, miny=1e9, maxx=-1, maxy=-1;
    for (var y=0; y<c.height; y+=3) for (var x=0; x<c.width; x+=3) {
      var i=(y*c.width+x)*4, v=(d[i]<<16)|(d[i+1]<<8)|d[i+2];
      h=(h*31+v)>>>0;
      if (Math.abs(v-bg)>8) { diff++; if(x<minx)minx=x; if(x>maxx)maxx=x; if(y<miny)miny=y; if(y>maxy)maxy=y; }
    }
    var r=c.getBoundingClientRect();
    return {w:c.width,h:c.height,diff:diff,hash:h,bbox:[minx,miny,maxx,maxy],
            rect:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)]};})(),
  gl: window.__gl,
  errs: (window.__errs||[]).slice(0,6)
})`;

const profile = mkdtempSync(join(tmpdir(), "kh-mesh-2d-edge-"));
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
  const host = new URL(base).hostname;
  for (const raw of cookies.map((c) => c.split(";")[0])) {
    const eq = raw.indexOf("=");
    if (eq < 1) continue;
    await send("Network.setCookie", { name: raw.slice(0, eq), value: raw.slice(eq + 1), domain: host, path: "/" });
  }
  await send("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
  await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });

  const offsite = () => requests.filter((r) => /^https?:\/\//i.test(r.url) && !r.url.startsWith(base) && !/^http:\/\/127\.0\.0\.1/.test(r.url));
  const notFound = () => requests.filter((r) => r.status === 404);

  async function open(path, want, timeout = 90) {
    requests = [];
    logs = [];
    await send("Page.navigate", { url: `${base}${path}` });
    let shot = null;
    for (let i = 0; i < timeout; i++) {
      await sleep(1000);
      shot = await evalIn(SNAP);
      if (shot && shot.h1 && (!want || want(shot))) return shot;
    }
    return shot;
  }
  const drawn = (s) => s.shell && s.shell.mode === "canvas2d" && s.px && s.px.diff > 200;
  const allErrs = [];

  // ---- 对照组：正常 WebGL2 设备仍走引擎，2D 不得劫持 ----
  const norm = await open(`/pages/${glbPage}`, (s) => s.shell && s.shell.mode !== "none");
  norm?.shell?.mode === "webgl" && norm.shell.hasModel && !norm.shell.has2d
    ? ok("M2D-01 正常设备仍走 WebGL 引擎", `mode=${norm.shell.mode} model-viewer=${norm.shell.hasModel}`)
    : no("M2D-01 正常设备仍走 WebGL 引擎", JSON.stringify(norm?.shell));
  allErrs.push(...(norm?.errs ?? []));

  // ---- 只有 WebGL1 的旧手机：Canvas2D 出图、不动 GL、拖动会变图 ----
  const w2 = await open(`/pages/${glbPage}?gl=w2`, drawn);
  if (w2?.shell?.mode === "canvas2d" && w2.shell.fallback === "none" && w2.shell.ready === "1" && w2.px?.diff > 200) {
    ok("M2D-02 无 WebGL2 时 Canvas2D 画出模型", `mode=${w2.shell.mode} 画布=${w2.px.w}x${w2.px.h} 非底色采样=${w2.px.diff} 包围盒=${JSON.stringify(w2.px.bbox)} 提示=${w2.shell.hint}`);
  } else no("M2D-02 无 WebGL2 时 Canvas2D 画出模型", JSON.stringify({ shell: w2?.shell, px: w2?.px }));
  (w2?.gl?.created ?? 1) === 0
    ? ok("M2D-03 兜底路径不创建任何 GL 上下文", `created=${w2.gl.created}`)
    : no("M2D-03 兜底路径不创建任何 GL 上下文", JSON.stringify(w2?.gl));
  const [rx, ry, rw, rh] = w2?.px?.rect ?? [0, 0, 0, 0];
  const cx = Math.round(rx + rw / 2), cy = Math.round(ry + rh / 2);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 4; i++) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + i * 18, y: cy + i * 7, button: "left", buttons: 1 });
    await sleep(60);
  }
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx + 72, y: cy + 28, button: "left", buttons: 0, clickCount: 1 });
  await sleep(500);
  const drag = await evalIn(SNAP);
  drag?.px && drag.px.hash !== w2?.px?.hash && drag.px.diff > 200
    ? ok("M2D-04 拖动旋转改变画面", `hash ${w2.px.hash} → ${drag.px.hash}，非底色采样=${drag.px.diff}`)
    : no("M2D-04 拖动旋转改变画面", JSON.stringify({ before: w2?.px, after: drag?.px }));
  allErrs.push(...(w2?.errs ?? []), ...(drag?.errs ?? []));

  // ---- 连 WebGL1 都没有 ----
  const none = await open(`/pages/${glbPage}?gl=none`, drawn);
  none?.shell?.mode === "canvas2d" && none.px?.diff > 200 && (none.gl?.created ?? 1) === 0
    ? ok("M2D-05 全无 WebGL 时同样走 Canvas2D", `mode=${none.shell.mode} 非底色采样=${none.px.diff} GL=${none.gl.created}`)
    : no("M2D-05 全无 WebGL 时同样走 Canvas2D", JSON.stringify({ shell: none?.shell, px: none?.px, gl: none?.gl }));
  allErrs.push(...(none?.errs ?? []));

  // ---- 有 WebGL2 但引擎开不出上下文（额度耗尽/驱动黑名单）：自动退回 2D ----
  const once = await open(`/pages/${glbPage}?gl=w2once`, drawn);
  once?.shell?.mode === "canvas2d" && once.px?.diff > 200 && (once.gl?.w2calls ?? 0) >= 2
    ? ok("M2D-06 引擎起不来时自动退回 Canvas2D", `w2 尝试=${once.gl.w2calls} 次，非底色采样=${once.px.diff}`)
    : no("M2D-06 引擎起不来时自动退回 Canvas2D", JSON.stringify({ shell: once?.shell, px: once?.px, gl: once?.gl }));
  allErrs.push(...(once?.errs ?? []));

  // ---- 2D 不支持的格式：给下载入口，不许空白 ----
  const wrl = await open(`/pages/${wrlPage}?gl=w2`, (s) => s.shell && s.shell.fallback !== "none");
  const wantHref = `/pages/${wrlPage}/objects/`;
  wrl?.shell?.fallback === "engine" && wrl.shell.dl?.href?.includes(wantHref) && !wrl.shell.has2d
    ? ok("M2D-07 无 2D 解析器的格式降级并给下载入口", `fallback=${wrl.shell.fallback} 提示=${wrl.shell.hint} 下载=${wrl.shell.dl.href}`)
    : no("M2D-07 无 2D 解析器的格式降级并给下载入口", JSON.stringify(wrl?.shell));
  allErrs.push(...(wrl?.errs ?? []));

  // ---- 切页后 2D 画布卸载 ----
  await open(`/pages/${glbPage}?gl=w2`, drawn);
  const switched = await evalIn(`(function(){
      var btn = Array.from(document.querySelectorAll(".tree-row")).filter(function(b){return /probe_2d_ctrl/i.test(b.textContent)})[0];
      if (!btn) return "no-tree-btn"; btn.click(); return "clicked";
    })()`);
  let after = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    after = await evalIn(SNAP);
    if (after?.h1 && after.shell === null) break;
  }
  switched === "clicked" && after?.shell === null
    ? ok("M2D-08 切页后 2D 画布随组件卸载", `切换=${switched}`)
    : no("M2D-08 切页后 2D 画布随组件卸载", JSON.stringify({ switched, h1: after?.h1, shell: after?.shell }));
  allErrs.push(...(after?.errs ?? []));

  const off = offsite();
  off.length === 0 && notFound().length === 0
    ? ok("M2D-09 全探针站外请求 0 条且无 404 资产", `末趟请求 ${requests.length} 条`)
    : no("M2D-09 全探针站外请求 0 条且无 404 资产", JSON.stringify({ off: off.slice(0, 4).map((r) => r.url.slice(0, 90)), nf: notFound().map((r) => r.url.slice(0, 90)) }));
  allErrs.length === 0
    ? ok("M2D-10 全程无未捕获异常", "errs=[]")
    : no("M2D-10 全程无未捕获异常", JSON.stringify(allErrs.slice(0, 8)));

  const warns = logs.filter((l) => l.startsWith("[error]")).slice(0, 6);
  console.log("INFO 控制台 error 行 " + (warns.length ? warns.join(" | ") : "无"));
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
  console.log(`\n[probe-mesh-2d] PASS=${pass} FAIL=${fail}`);
  cleanup();
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.error("PROBE ERROR " + ((e && e.stack) || e));
  cleanup();
  process.exit(2);
}
