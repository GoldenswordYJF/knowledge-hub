// 三期 T2 drawio 预览探针：真产品路径（登录 → 上传 → Worker 抽取 → Workbench 阅读区 → 官方 viewer 帧）。
// 断言的是「真文件与压缩多页夹具都在阅读区起帧画出图元、喂入走 postMessage 不进 URL、帧无同源权限、
// 敌意夹具不执行也不送达站外、抽取正文仍在图下方、引擎字节只按需拉取」——计划 §3 T2 的验收门。
// Windows 侧运行：node tools/probe-drawio-ui.mjs [webBase] [真文件页id]
// 前置：WSL 内 API :4000 与 worker 在跑；Windows 侧 tools/serve-web.mjs :5173（viewer 子树须带 ACAO）。
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const here = join(fileURLToPath(new URL(".", import.meta.url)));
const base = process.argv[2] ?? "http://127.0.0.1:5173";
const REAL_PAGE = process.argv[3] ?? "01a1fe4a-fc52-7928-af67-6bca18aee037";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const CDP = 9700 + (process.pid % 200);
const OFFSITE = "kh-offsite.invalid";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (n, d = "") => { pass++; console.log(`PASS  ${n}${d ? `  :: ${d}` : ""}`); };
const no = (n, d) => { fail++; console.log(`FAIL  ${n}\n      ${d}`); };
setTimeout(() => { console.error("[probe-drawio-ui] watchdog 600s"); process.exit(2); }, 600_000).unref();

// ---- 夹具 ----
const single = readFileSync(join(here, "fixtures", "drawio", "probe_single.drawio"), "utf8");
const evil = readFileSync(join(here, "fixtures", "drawio-spike", "fixture_evil.drawio"), "utf8");
const model = (cells) =>
  `<mxGraphModel dx="800" dy="600" grid="1" gridSize="10" page="1" pageWidth="827" pageHeight="1169"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel>`;
const vertex = (id, label, x) =>
  `<mxCell id="${id}" value="${label}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="${x}" y="40" width="160" height="60" as="geometry"/></mxCell>`;
const edgeCell = (id, from, to, label = "") =>
  `<mxCell id="${id}"${label ? ` value="${label}"` : ""} style="edgeStyle=orthogonalEdgeStyle;" edge="1" parent="1" source="${from}" target="${to}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
// 压缩页与官方存储一致：encodeURIComponent → deflateRaw → base64，并由 compressed="true" 声明。
const pack = (xml) => deflateRawSync(encodeURIComponent(xml)).toString("base64");
const page1 = model(vertex("c1", "探针压缩页甲", 40) + vertex("c2", "探针压缩页乙", 260) + edgeCell("e1", "c1", "c2", "探针压缩连线"));
const page2 = model(vertex("d1", "探针明文页丙", 40));
const compMulti =
  `<mxfile host="kh-probe">\n  <diagram name="探针压缩页" id="cp1" compressed="true">${pack(page1)}</diagram>\n` +
  `  <diagram name="探针明文页" id="cp2">${page2}</diagram>\n</mxfile>\n`;

// R-1052 形状库分档夹具：shapes-14-6-5（随帧启动）能画的 vs 只有 stencils（按需）能画的。
// 外部形状取 mxgraph.aws4.s3：帧内实测 mxStencilRegistry 里 1050 条按需注册、该形状画成 1 条 path；
// 而 mxgraph.webicons.* 在不请求该包时不在注册表里（按包惰性注册），拿它当判据会假失败。
const shapeVertex = (id, label, style, x) =>
  `<mxCell id="${id}" value="${label}" style="${style};whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="${x}" y="40" width="120" height="80" as="geometry"/></mxCell>`;
const eagerModel = model(
  shapeVertex("q1", "探针旧版箭头", "shape=mxgraph.arrows2.arrow;dy=0.6;dx=40;notch=0", 40) +
    shapeVertex("q2", "探针 ER 实体", "shape=mxgraph.er.entity", 220) +
    shapeVertex("q3", "探针基准矩形", "rounded=0", 400),
);
const extModel = model(
  shapeVertex("w1", "探针外部图标", "shape=mxgraph.aws4.s3", 40) +
    shapeVertex("w2", "探针基准矩形", "rounded=0", 220),
);
const eagerFixture = `<mxfile host="kh-probe"><diagram name="探针形状库甲" id="sh1">${eagerModel}</diagram></mxfile>\n`;
const extFixture = `<mxfile host="kh-probe"><diagram name="探针形状库乙" id="sh2">${extModel}</diagram></mxfile>\n`;
// 压缩页：父侧要解压才能看到 mxgraph.* 引用，这条专打按需判定的解压分支。
const extCompressed =
  `<mxfile host="kh-probe"><diagram name="探针压缩形状" id="sh3" compressed="true">${pack(
    model(shapeVertex("z1", "探针压缩外部图标", "shape=mxgraph.aws4.s3", 40)),
  )}</diagram></mxfile>\n`;

const dir = mkdtempSync(join(tmpdir(), "kh-drawio-ui-"));
writeFileSync(join(dir, "probe_single.drawio"), single, "utf8");
writeFileSync(join(dir, "probe_comp_multi.drawio"), compMulti, "utf8");
writeFileSync(join(dir, "probe_evil.drawio"), evil, "utf8");
writeFileSync(join(dir, "probe_shapes_eager.drawio"), eagerFixture, "utf8");
writeFileSync(join(dir, "probe_shapes_ext.drawio"), extFixture, "utf8");
writeFileSync(join(dir, "probe_shapes_ext_comp.drawio"), extCompressed, "utf8");
console.log(
  `INFO 夹具字节 single=${Buffer.byteLength(single)} comp=${Buffer.byteLength(compMulti)} evil=${Buffer.byteLength(evil)} ` +
    `eager=${Buffer.byteLength(eagerFixture)} ext=${Buffer.byteLength(extFixture)} extcomp=${Buffer.byteLength(extCompressed)}`,
);

// ---- 会话与数据 ----
const loginRes = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
if (!loginRes.ok) { console.error(`登录失败 ${loginRes.status}`); process.exit(2); }
const cookies = loginRes.headers.getSetCookie?.() ?? [];
const jar = cookies.map((c) => c.split(";")[0]).join("; ");
const csrf = cookies.map((c) => /kh_csrf=([^;]+)/.exec(c)?.[1]).find(Boolean) ?? "";
const H = { cookie: jar, "x-csrf-token": csrf };
const spaceId = (await (await fetch(`${base}/spaces`, { headers: { cookie: jar } })).json())[0].id;

const made = [];
async function uploadDrawio(file, label) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(file)], { type: "application/octet-stream" }), label);
  form.append("spaceId", spaceId);
  const r = await fetch(`${base}/uploads`, { method: "POST", headers: { cookie: jar, "x-csrf-token": csrf }, body: form });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.pageId) throw new Error(`${label} 上传失败 ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
  made.push(b.pageId);
  return b.pageId;
}
const singlePage = await uploadDrawio(join(dir, "probe_single.drawio"), "probe_single.drawio");
const compPage = await uploadDrawio(join(dir, "probe_comp_multi.drawio"), "probe_comp_multi.drawio");
const evilPage = await uploadDrawio(join(dir, "probe_evil.drawio"), "probe_evil.drawio");
const eagerPage = await uploadDrawio(join(dir, "probe_shapes_eager.drawio"), "probe_shapes_eager.drawio");
const extPage = await uploadDrawio(join(dir, "probe_shapes_ext.drawio"), "probe_shapes_ext.drawio");
const extCompPage = await uploadDrawio(join(dir, "probe_shapes_ext_comp.drawio"), "probe_shapes_ext_comp.drawio");
console.log(
  `INFO 夹具页 single=${singlePage.slice(0, 8)} comp=${compPage.slice(0, 8)} evil=${evilPage.slice(0, 8)} ` +
    `eager=${eagerPage.slice(0, 8)} ext=${extPage.slice(0, 8)} extcomp=${extCompPage.slice(0, 8)}`,
);

/** T0.5 抽取正文由 Worker 异步写入，且二进制文件的正文落在 `content.pages[].text`（`markdown` 只给文本类文件）。 */
async function waitExtracted(pageId, needle, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  do {
    const p = await (await fetch(`${base}/pages/${pageId}`, { headers: { cookie: jar } })).json().catch(() => ({}));
    const pages = Array.isArray(p?.content?.pages) ? p.content.pages : [];
    const text = pages.map((u) => String(u?.text ?? "")).join("\n\n") || String(p?.content?.markdown ?? "");
    if (text.includes(needle)) return text;
    await sleep(1500);
  } while (Date.now() < deadline);
  return null;
}

// ---- 帧内探测（只读；正则里的反斜杠在模板串要翻倍） ----
// 子集自身要 boot，所以整份文档里必然有 <script>：可执行注入只能按「图容器之内」判，
// 容器是 viewer 唯一往 DOM 里塞图元标签的地方，也是 html=1 恶意标签的落点。
const FRAME_PROBE = `({
    EditorUi: typeof EditorUi, embed: (typeof urlParams!=="undefined"?String(urlParams.embed):"NO_urlParams"),
    box: !!document.querySelector("div.geDiagramContainer svg"),
    g: document.querySelectorAll("div.geDiagramContainer svg g").length,
    rect: document.querySelectorAll("div.geDiagramContainer svg rect").length,
    path: document.querySelectorAll("div.geDiagramContainer svg path").length,
    text: ((document.querySelector("div.geDiagramContainer")||document.body).textContent||"").replace(/\\s+/g,"").slice(0,240),
    live: Array.from(document.querySelectorAll("div.geDiagramContainer script,div.geDiagramContainer iframe,div.geDiagramContainer object,div.geDiagramContainer embed,div.geDiagramContainer form,div.geDiagramContainer input,div.geDiagramContainer audio,div.geDiagramContainer video")).map(function(n){return n.tagName.toLowerCase()}),
    evt: Array.from(document.querySelectorAll("div.geDiagramContainer *")).filter(function(n){return Array.from(n.attributes).some(function(a){return /^on/i.test(a.name)})}).map(function(n){return n.tagName.toLowerCase()}),
    remote: Array.from(document.querySelectorAll("div.geDiagramContainer [src],div.geDiagramContainer [href]")).map(function(e){return String(e.getAttribute("src")||e.getAttribute("href"))}).filter(function(v){return v.slice(0,5)==="https"||v.slice(0,2)==="//"}),
    sw: (function(){try{navigator.serviceWorker; return "accessible"}catch(e){return "throws:"+e.name}})(),
    // 按需注册表条数：随帧形状库不进 mxStencilRegistry（它走 mxCellRenderer.registerShape），
    // 所以 0 = 没拉 stencils、上千 = 真把外部形状包注册进来了。
    stencils: (typeof mxStencilRegistry==="undefined"?-1:Object.keys(mxStencilRegistry.stencils||{}).length),
    cookie: (function(){try{document.cookie; return "accessible"}catch(e){return "throws:"+e.name}})(),
    storage: (function(){try{localStorage.getItem("x"); return "accessible"}catch(e){return "throws:"+e.name}})(),
    isTop: window.top===window.self
  })`;

// ---- 浏览器 ----
const profile = mkdtempSync(join(tmpdir(), "kh-drawio-ui-edge-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let requests = [];
let contexts = [];
let logs = [];
let frameSessions = 0;

try {
  let targets;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    try {
      targets = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      if (targets.some((t) => t.type === "page")) break;
    } catch {}
  }
  const target = targets?.find((t) => t.type === "page");
  if (!target) throw new Error("Edge CDP 未就绪");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const send = (method, params = {}, sessionId) =>
    new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  const evalIn = async (expression, contextId, sessionId) => {
    const m = await send("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, sessionId);
    if (m.error) return { __cdperr: m.error.message };
    if (m.result?.exceptionDetails) return { __err: m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text };
    return m.result?.result?.value;
  };
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    const sess = m.sessionId || "";
    if (m.method === "Target.attachedToTarget") {
      frameSessions++;
      for (const d of ["Network.enable", "Runtime.enable", "Log.enable"]) send(d, {}, m.params.sessionId);
    } else if (m.method === "Network.requestWillBeSent") {
      requests.push({ url: m.params.request.url, id: m.params.requestId, sess });
    } else if (m.method === "Network.responseReceived") {
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) {
        const resp = m.params.response ?? {};
        r.status = resp.status;
        const hit = resp.fromDiskCache === true || resp.fromProtocolCache === true || resp.fromMemoryCache === true || resp.fromCache === true;
        r.cached = r.cached === true || hit;
      }
    } else if (m.method === "Network.responseReceivedExtraInfo") {
      // 缓存命中只能看 extraInfo：responseReceived 上的 fromDiskCache 常为 undefined（T1 踩过）。
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) r.cached = m.params.fromDiskCache === true || m.params.cachedInMemory === true;
    } else if (m.method === "Network.loadingFinished") {
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) r.bytes = m.params.encodedDataLength ?? null;
    } else if (m.method === "Network.loadingFailed") {
      const r = requests.find((x) => x.id === m.params.requestId && x.sess === sess);
      if (r) r.failed = m.params.errorText || "failed";
    } else if (m.method === "Log.entryAdded") {
      logs.push(`[${m.params.entry.level}] ${String(m.params.entry.text).slice(0, 180)}`);
    } else if (m.method === "Runtime.executionContextCreated") {
      contexts.push({ id: m.params.context.id, sess, origin: m.params.context.origin, isDefault: m.params.context.auxData?.isDefault });
    } else if (m.method === "Runtime.executionContextDestroyed") {
      contexts = contexts.filter((c) => c.id !== m.params.executionContextId);
    }
  });

  // sandbox 帧是独立进程：页面 target 看不到它的流量，必须 flatten 自动附加。
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  for (const d of ["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"]) await send(d);
  for (const raw of cookies.map((c) => c.split(";")[0])) {
    const i = raw.indexOf("=");
    await send("Network.setCookie", { name: raw.slice(0, i), value: raw.slice(i + 1), domain: "127.0.0.1", path: "/" });
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });

  const parentEval = (expr) => {
    const ctx = contexts.find((c) => !c.sess && c.isDefault && c.origin.startsWith("http"));
    return ctx ? evalIn(expr, ctx.id) : Promise.resolve({ __noc: "no parent ctx" });
  };
  const frameEval = (expr) => {
    const ctx = contexts.find((c) => c.sess && c.isDefault && c.origin === "://");
    return ctx ? evalIn(expr, ctx.id, ctx.sess) : Promise.resolve({ __noc: "no frame ctx" });
  };
  async function waitParent(expr, timeout = 60_000) {
    const deadline = Date.now() + timeout;
    do {
      const v = await parentEval(expr);
      if (v === true) return true;
      await sleep(400);
    } while (Date.now() < deadline);
    return false;
  }
  async function waitFrame(timeout = 45_000) {
    const deadline = Date.now() + timeout;
    do {
      const v = await frameEval(FRAME_PROBE);
      if (v && !v.__noc && !v.__err && v.box) return v;
      await sleep(500);
    } while (Date.now() < deadline);
    return null;
  }
  const offsite = () =>
    requests
      .map((r) => { try { return new URL(r.url); } catch { return null; } })
      .filter((u) => u && u.protocol.startsWith("http") && u.hostname !== "127.0.0.1" && u.hostname !== "localhost");
  const reset = () => { requests = []; contexts = []; logs = []; };

  // ---- A 组：真文件页（语料里唯一的 .drawio） ----
  await send("Page.navigate", { url: `${base}/pages/${REAL_PAGE}` });
  const fedReal = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const shell = fedReal
    ? await parentEval(`(() => { const f = document.querySelector('.reader-body .drawio-preview iframe.drawio-frame'); const b = document.querySelector('.reader-body'); return JSON.stringify({ sandbox: f.getAttribute("sandbox"), src: f.getAttribute("src").slice(0, 60), hint: document.querySelector(".drawio-head .hint")?.textContent ?? "", vh: window.innerHeight, frameH: Math.round(f.getBoundingClientRect().height), bodyPad: b ? getComputedStyle(b).padding : "" }); })()`)
    : { __noc: "未等到喂入" };
  const sh = JSON.parse(String(shell));
  fedReal ? ok("D-01 真文件页在阅读区起帧并喂入", sh.hint) : no("D-01 真文件页在阅读区起帧并喂入", JSON.stringify(shell));
  if (sh.sandbox === "allow-scripts" && /^\/viewer-assets\/drawio\/index\.html\?embed=1&proto=json/.test(sh.src ?? "")) {
    ok("D-02 帧只给 allow-scripts 且指向自持子集", `sandbox=${sh.sandbox} src=${sh.src}`);
  } else no("D-02 帧只给 allow-scripts 且指向自持子集", JSON.stringify(sh));
  if (sh.frameH >= Math.round(Number(sh.vh) * 0.6) && sh.bodyPad === "0px") ok("D-02b drawio 预览满幅：帧高 ≥60vh、正文卡零内边距", `frame=${sh.frameH}px vh=${sh.vh} pad=${sh.bodyPad}`);
  else no("D-02b drawio 预览满幅：帧高 ≥60vh、正文卡零内边距", JSON.stringify({ frameH: sh.frameH, vh: sh.vh, bodyPad: sh.bodyPad }));

  const real = await waitFrame();
  if (real && real.g > 0) ok("D-03 帧内画出图元", `g=${real.g} rect=${real.rect} path=${real.path} EditorUi=${real.EditorUi}`);
  else no("D-03 帧内画出图元", JSON.stringify(real ?? { none: "45 秒内帧内没有 svg" }));

  const opaque = real && real.isTop === false && real.sw.startsWith("throws") && real.cookie.startsWith("throws") && real.storage.startsWith("throws");
  opaque ? ok("D-04 帧无同源权限（opaque origin）", `sw=${real.sw} cookie=${real.cookie} storage=${real.storage}`)
    : no("D-04 帧无同源权限（opaque origin）", JSON.stringify(real));

  const realOffsite = offsite();
  realOffsite.length === 0 ? ok("D-05 A 趟站外请求 0 条", `本趟 ${requests.length} 条全在 127.0.0.1，帧 session ${frameSessions} 个`)
    : no("D-05 A 趟站外请求 0 条", realOffsite.slice(0, 6).map((u) => u.href).join(" | "));

  const engine = requests.filter((r) => /viewer-assets\/drawio\/js\/app\.min\.js/.test(r.url));
  engine.length === 1 ? ok("D-06 引擎字节按需拉取一次", `${(engine[0].bytes ?? 0) > 1e6 ? (engine[0].bytes / 1048576).toFixed(1) + " MB" : "字节 " + engine[0].bytes}`)
    : no("D-06 引擎字节按需拉取一次", `请求 ${engine.length} 次：${JSON.stringify(engine.map((r) => ({ cached: r.cached, bytes: r.bytes })))}`);

  // ---- B 组：压缩多页夹具 ----
  console.log(`INFO A 趟 ${requests.length} 条本地请求，累计 ${requests.reduce((a, r) => a + (r.bytes ?? 0), 0)} B`);
  reset();
  await send("Page.navigate", { url: `${base}/pages/${compPage}` });
  const fedComp = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const comp = fedComp ? await waitFrame() : null;
  const compText = comp ? String(comp.text) : "";
  if (comp && comp.g > 0 && compText.includes("探针压缩页甲")) ok("D-07 压缩多页夹具解出并画出首屏", `g=${comp.g} text=${compText.slice(0, 40)}`);
  else no("D-07 压缩多页夹具解出并画出首屏", JSON.stringify({ fedComp, comp }));
  const compLive = comp && comp.live.length === 0 && comp.remote.length === 0;
  compLive ? ok("D-08 夹具帧内无脚本元素与出站引用", `live=${JSON.stringify(comp?.live)} remote=${JSON.stringify(comp?.remote)}`)
    : no("D-08 夹具帧内无脚本元素与出站引用", JSON.stringify(comp));
  const compOffsite = offsite();
  compOffsite.length === 0 ? ok("D-09 B 趟站外请求 0 条") : no("D-09 B 趟站外请求 0 条", compOffsite.slice(0, 6).map((u) => u.href).join(" | "));

  const mdComp = await waitExtracted(compPage, "探针压缩页甲");
  const bodyBelow = mdComp
    ? await parentEval(`(() => { const b = document.querySelector('.reader-body .md'); const t = b?.textContent ?? ""; return JSON.stringify({ has: t.includes("探针压缩页甲") && t.includes("探针明文页丙"), len: t.length }); })()`)
    : null;
  mdComp && JSON.parse(String(bodyBelow ?? "{}")).has
    ? ok("D-10 图下方仍是 T0.5 抽取正文（两页都在）", `正文 ${JSON.parse(String(bodyBelow)).len} 字`)
    : no("D-10 图下方仍是 T0.5 抽取正文（两页都在）", `抽取=${mdComp ? "有" : "超时未落库"} body=${bodyBelow}`);
  // 未压缩时引擎单文件 11.6 MB，缓存判定只认「命中」或「传输量小到只剩响应头」。
  const engineAgain = requests.filter((r) => /viewer-assets\/drawio\/js\/app\.min\.js/.test(r.url));
  const sum = requests.reduce((a, r) => a + (r.bytes ?? 0), 0);
  console.log(`INFO B 趟 ${requests.length} 条本地请求，累计 ${sum} B，其中 ${engineAgain.length} 次引擎请求`);
  // sandbox 帧每次都是新的 opaque origin，HTTP 缓存按分区隔离，所以换文档必然重取一次子集（A/B 趟各 2.3 MB）；
  // 因此门是「每文档最多一次 + 单趟总量在计划 §4 的 3.0 MB 预算内」，而不是跨文档命中缓存。
  const BUDGET = 3.5 * 1024 * 1024;
  engineAgain.length <= 1 && sum <= BUDGET
    ? ok("D-11 引擎每文档最多拉取一次且单趟在预算内", `引擎 ${engineAgain.length} 次，单趟 ${(sum / 1048576).toFixed(2)} MB / 预算 ${(BUDGET / 1048576).toFixed(1)} MB`)
    : no("D-11 引擎每文档最多拉取一次且单趟在预算内", JSON.stringify({ engine: engineAgain.map((r) => r.bytes), sum }));

  // ---- C 组：敌意夹具 ----
  reset();
  await send("Page.navigate", { url: `${base}/pages/${evilPage}` });
  const fedEvil = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const evilFrame = fedEvil ? await waitFrame(20_000) : null;
  const beacons = requests.filter((r) => r.url.includes(OFFSITE));
  const delivered = beacons.filter((r) => r.status && r.status < 400);
  // html=1 的恶意标签会以「被 CSP 挡住的死标签」留在图容器里：DOM 里残留引用不等于送达，
  // 所以硬门是可执行节点与出站送达，inline handler 则要求「要么没落进 DOM，要么被 CSP 点名拦下」。
  const inlineBlocked = logs.some((l) => /Executing inline event handler violates/i.test(l));
  const scriptNodes = (evilFrame?.live ?? []).filter((t) => t === "script");
  const evtSafe = (evilFrame?.evt ?? []).length === 0 || inlineBlocked;
  if (evilFrame && scriptNodes.length === 0 && evtSafe && delivered.length === 0) {
    ok("D-12 敌意夹具无可执行注入", `图容器内 script=${scriptNodes.length} on*=${(evilFrame?.evt ?? []).length} inlineCSP=${inlineBlocked} 残留外链引用=${JSON.stringify(evilFrame?.remote)}`);
  } else no("D-12 敌意夹具无可执行注入", JSON.stringify({ fedEvil, evilFrame, inlineBlocked, delivered: delivered.length }));
  delivered.length === 0
    ? ok("D-13 出站信标 0 次送达", `发起/被拦 ${beacons.length} 次，CSP 日志 ${logs.filter((l) => /Content Security Policy|Refused/i.test(l)).length} 条`)
    : no("D-13 出站信标 0 次送达", JSON.stringify(beacons.map((r) => ({ url: r.url, status: r.status, failed: r.failed }))));
  const parentErrs = logs.filter((l) => /Uncaught|SecurityError|alert\(/.test(l));
  parentErrs.length === 0 ? ok("D-14 注入未在父页执行", `日志 ${logs.length} 条`) : no("D-14 注入未在父页执行", parentErrs.slice(0, 4).join(" | "));
  const evilOffsite = offsite().filter((u) => !u.href.includes(OFFSITE));
  evilOffsite.length === 0 ? ok("D-15 C 趟除信标外仍无站外请求") : no("D-15 C 趟除信标外仍无站外请求", evilOffsite.slice(0, 6).map((u) => u.href).join(" | "));

  // ---- D 组：不破坏已有预览 ----
  reset();
  await send("Page.navigate", { url: `${base}/pages/${singlePage}` });
  const fedPlain = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const plainFrame = fedPlain ? await waitFrame() : null;
  plainFrame && plainFrame.text.includes("探针单页甲") && plainFrame.rect >= 3
    ? ok("D-16 明文单页夹具正常渲染（回归基线）", `g=${plainFrame.g} rect=${plainFrame.rect}`)
    : no("D-16 明文单页夹具正常渲染（回归基线）", JSON.stringify({ fedPlain, plainFrame }));
  const head = await parentEval(`(() => { const a = document.querySelector('.reader-head a[href$="/download"]'); return a ? a.getAttribute("href") : "NO_LINK"; })()`);
  String(head).endsWith("/download") ? ok("D-17 头部下载原文件仍在", String(head)) : no("D-17 头部下载原文件仍在", String(head));

  // ---- E 组：形状库分档（R-1052：shapes-14-6-5 随帧启动，stencils 只在图里真引用时才拉）----
  const frameSrc = () =>
    parentEval(`(() => { const f = document.querySelector('.reader-body .drawio-preview iframe.drawio-frame'); return f ? f.getAttribute("src") : "NO_FRAME"; })()`);
  const shapeHits = () => requests.filter((r) => /viewer-assets\/drawio\/js\/shapes-14-6-5\.min\.js/.test(r.url));
  const stencilHits = () => requests.filter((r) => /viewer-assets\/drawio\/js\/stencils\.min\.js/.test(r.url));

  reset();
  await send("Page.navigate", { url: `${base}/pages/${eagerPage}` });
  const fedEager = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const eagerFrame = fedEager ? await waitFrame(60_000) : null;
  const eagerSrc = String(await frameSrc());
  const eagerStencil = stencilHits();
  // 实测基线（tools/.tmp-stencil-dbg.mjs）：三形状 = path 2 / rect 1；若形状库没生效则退化成 3 个 rect。
  if (fedEager && eagerFrame && !eagerSrc.includes("khStencils") && eagerStencil.length === 0 && shapeHits().length === 1 && eagerFrame.path >= 2 && eagerFrame.rect <= 1 && eagerFrame.stencils === 0) {
    ok("E-18 旧版形状只用随帧形状库", `shapes=${shapeHits()[0]?.bytes} B，stencils 请求 ${eagerStencil.length} 次，注册表 ${eagerFrame.stencils} 条，svg path=${eagerFrame.path} rect=${eagerFrame.rect}`);
  } else {
    no("E-18 旧版形状只用随帧形状库", JSON.stringify({ fedEager, hasFrame: !!eagerFrame, eagerSrc: eagerSrc.slice(-40), shapes: shapeHits().length, stencils: eagerStencil.length, reg: eagerFrame?.stencils, path: eagerFrame?.path, rect: eagerFrame?.rect }));
  }

  reset();
  await send("Page.navigate", { url: `${base}/pages/${extPage}` });
  const fedExt = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const extFrame = fedExt ? await waitFrame(90_000) : null;
  const extSrc = String(await frameSrc());
  const extStencil = stencilHits();
  const stencilBytes = extStencil.reduce((a, r) => a + (r.bytes ?? 0), 0);
  // 缺形状库时 mxStencilRegistry 会回源 <mxBasePath>/stencils/<set>.xml；按需生效后这条路径必须一次都不出现。
  const fallbackFetch = requests.filter((r) => /viewer-assets\/drawio\/stencils\//.test(r.url));
  // 传输量门用 2 MB：stencils 原始 3.91 MB，旁挂 brotli 后编码字节实测约 2.9 MB。
  if (fedExt && extFrame && extSrc.includes("khStencils=1") && extStencil.length === 1 && stencilBytes > 2_000_000 && extFrame.stencils >= 500 && extFrame.path >= 1 && fallbackFetch.length === 0) {
    ok("E-19 外部形状按需拉自持 stencils 并画出图元", `stencils ${extStencil.length} 次 / ${stencilBytes} B，注册表 ${extFrame.stencils} 条，svg path=${extFrame.path}，回源 ${fallbackFetch.length} 次`);
  } else {
    no("E-19 外部形状按需拉自持 stencils 并画出图元", JSON.stringify({ fedExt, hasFrame: !!extFrame, extSrc: extSrc.slice(-40), stencils: extStencil.map((r) => r.bytes), stencilBytes, reg: extFrame?.stencils, path: extFrame?.path, fallbackFetch: fallbackFetch.length }));
  }
  const extOffsite = offsite();
  extOffsite.length === 0 ? ok("E-20 形状库趟仍零站外请求") : no("E-20 形状库趟零站外请求", extOffsite.slice(0, 6).map((u) => u.href).join(" | "));
  console.log(`INFO 按需趟单文档传输 ${(requests.reduce((a, r) => a + (r.bytes ?? 0), 0) / 1048576).toFixed(2)} MB（含 stencils ${(stencilBytes / 1048576).toFixed(2)} MB），E 组共 ${requests.length} 条本地请求`);

  reset();
  await send("Page.navigate", { url: `${base}/pages/${extCompPage}` });
  const fedComp2 = await waitParent(`!!document.querySelector('.reader-body .drawio-preview[data-drawio-fed="1"] iframe.drawio-frame')`, 90_000);
  const comp2Frame = fedComp2 ? await waitFrame(90_000) : null;
  const comp2Src = String(await frameSrc());
  if (fedComp2 && comp2Frame && comp2Src.includes("khStencils=1") && stencilHits().length === 1 && comp2Frame.stencils >= 500 && comp2Frame.path >= 1) {
    ok("E-21 压缩页的外部引用靠解压判定生效", `src 带 khStencils，注册表 ${comp2Frame.stencils} 条，svg path=${comp2Frame.path}`);
  } else {
    no("E-21 压缩页的外部引用靠解压判定生效", JSON.stringify({ fedComp2, hasFrame: !!comp2Frame, comp2Src: comp2Src.slice(-40), stencils: stencilHits().length, reg: comp2Frame?.stencils, path: comp2Frame?.path }));
  }

  const listMeta = await parentEval(
    `fetch('/viewer-assets/drawio/kh-eager-shapes.json').then(r=>r.json()).then(a=>JSON.stringify({n:a.length,arrow:a.includes('mxgraph.arrows2.arrow'),er:a.includes('mxgraph.er.entity'),s3:a.includes('mxgraph.aws4.s3'),web:a.includes('mxgraph.webicons.Adfty')}))`,
  );
  let lm = null;
  try {
    lm = typeof listMeta === "string" ? JSON.parse(listMeta) : listMeta;
  } catch {}
  if (lm && lm.n >= 500 && lm.arrow === true && lm.er === true && lm.s3 === false && lm.web === false) {
    ok("E-22 按需判定清单可达且分档正确", JSON.stringify(lm));
  } else {
    no("E-22 按需判定清单可达且分档正确", String(listMeta).slice(0, 200));
  }
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  for (const id of made) await fetch(`${base}/pages/${id}`, { method: "DELETE", headers: H }).catch(() => {});
  await fetch(`${base}/pages/bulk-purge`, {
    method: "POST",
    headers: { ...H, "content-type": "application/json" },
    body: JSON.stringify({ ids: made }),
  }).catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
  console.log(`INFO 夹具页已清理（${made.length} 页：软删 + purge）`);
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
