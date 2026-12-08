// 三期 T1 mermaid 离线预览探针：真页面 × 真路由 × 真 CDP 网络账。
// 断言的是「围栏与 .mmd 文件页都在阅读区正文里画成图、非 mermaid 围栏逐字节不变、
// htmlLabels + secure 挡住注入与出站、语法错误与超长源码都降级成代码块、引擎只按需拉一次、站外请求 0 条」。
// Windows 侧运行：node tools/probe-mermaid-ui.mjs [webBase]
// 前置：tools/serve-web.mjs 已在 :5173 起好静态站并把 API 反代到 WSL :4000。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const port = 9600 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (n, d = "") => { pass++; console.log(`PASS  ${n}${d ? `  :: ${d}` : ""}`); };
const no = (n, d) => { fail++; console.log(`FAIL  ${n}\n      ${d}`); };
setTimeout(() => { console.error("[probe-mermaid-ui] watchdog 300s"); process.exit(2); }, 300_000).unref();

// ---- 夹具 ----
const JS_SRC = `const khProbe = "非 mermaid 围栏必须逐字节不变";\nfor (const [k, v] of Object.entries({ 甲: 1 })) console.log(k, v);`;
const noteMarkdown = [
  "# mermaid 探针",
  "",
  "```mermaid",
  "graph TD",
  "  甲[探针甲节点] --> 乙{探针乙判据}",
  "  乙 -->|探针分支丙| 丙(探针丙终点)",
  "```",
  "",
  "```js",
  JS_SRC,
  "```",
  "",
  "```mermaid",
  'graph TD',
  '  A["<img src=x onerror=alert(1)>"] --> B[探针注入靶]',
  "```",
  "",
  "```mermaid",
  "graph TD",
  '  D["<img src=https://kh-offsite.invalid/x.gif>"] --> E["<a href=https://kh-offsite.invalid/e>探针出站靶</a>"]',
  '  F["<iframe src=https://kh-offsite.invalid/f></iframe>"] --> E',
  "```",
  "",
  "```mermaid",
  "%%{init: {'htmlLabels': true, 'securityLevel': 'loose'}}%%",
  "graph TD",
  '  G["<img src=https://kh-offsite.invalid/g.gif onerror=alert(3)>"] --> H[探针指令靶]',
  "```",
  "",
  "```mermaid",
  "graph TD",
  "  探针残缺 --> [",
  "```",
  "",
].join("\n");

// 超阈值夹具：64 KB 门禁要按 UTF-8 字节算，这里造一份 ~70 KB 的合法源码。
const bigLines = ["graph LR"];
for (let i = 0; i < 2400; i++) bigLines.push(`  n${i}[探针冗长节点${i}] --> n${i + 1}[探针冗长节点${i + 1}]`);
const bigMmd = bigLines.join("\n") + "\n";
const smallMmd = "flowchart LR\n  甲[文件页探针甲] --> 乙[文件页探针乙]\n";

const dir = mkdtempSync(join(tmpdir(), "kh-mermaid-"));
writeFileSync(join(dir, "small.mmd"), smallMmd, "utf8");
writeFileSync(join(dir, "big.mmd"), bigMmd, "utf8");

// ---- 会话与数据 ----
const loginRes = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
if (!loginRes.ok) { console.error(`登录失败 ${loginRes.status}`); process.exit(2); }
const jar = (loginRes.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const csrf = (loginRes.headers.getSetCookie?.() ?? [])
  .map((c) => /kh_csrf=([^;]+)/.exec(c)?.[1])
  .find(Boolean) ?? "";
const H = { cookie: jar, "x-csrf-token": csrf };
const spaceId = (await (await fetch(`${base}/spaces`, { headers: { cookie: jar } })).json())[0].id;

const madePages = [];
const noteRes = await fetch(`${base}/pages`, {
  method: "POST",
  headers: { ...H, "content-type": "application/json" },
  body: JSON.stringify({ spaceId, title: "mermaid 围栏探针", content: { markdown: noteMarkdown } }),
});
const noteBody = await noteRes.json().catch(() => ({}));
if (noteRes.ok && noteBody.id) madePages.push(noteBody.id);
else { console.error(`建笔记失败 ${noteRes.status} ${JSON.stringify(noteBody).slice(0, 200)}`); process.exit(2); }
const noteId = noteBody.id;

async function uploadMmd(file, label) {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(file)], { type: "text/plain" }), label);
  form.append("spaceId", spaceId);
  const r = await fetch(`${base}/uploads`, { method: "POST", headers: { cookie: jar, "x-csrf-token": csrf }, body: form });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.pageId) throw new Error(`${label} 上传失败 ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
  madePages.push(b.pageId);
  return b.pageId;
}
const smallPageId = await uploadMmd(join(dir, "small.mmd"), "small.mmd");
const bigPageId = await uploadMmd(join(dir, "big.mmd"), "big.mmd");
console.log(`INFO 夹具 page note=${noteId.slice(0, 8)} small=${smallPageId.slice(0, 8)} big=${bigPageId.slice(0, 8)} bigBytes=${Buffer.byteLength(bigMmd)}`);

// ---- 浏览器 ----
const profile = mkdtempSync(join(tmpdir(), "kh-mermaid-edge-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
const requests = [];
let ws;

try {
  let targets;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.some((t) => t.type === "page")) break;
    } catch {}
  }
  const target = targets?.find((t) => t.type === "page");
  if (!target) throw new Error("Edge CDP 未就绪");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === "Network.requestWillBeSent") {
      requests.push({ url: m.params.request.url, page: m.params.frameId, id: m.params.requestId });
    } else if (m.method === "Network.responseReceived") {
      const r = requests.find((x) => x.id === m.params.requestId);
      const resp = m.params.response ?? {};
      if (r) r.cached = resp.fromDiskCache === true || resp.fromProtocolCache === true || resp.fromMemoryCache === true || resp.fromCache === true;
    } else if (m.method === "Network.loadingFinished") {
      const r = requests.find((x) => x.id === m.params.requestId);
      if (r) r.bytes = m.params.encodedDataLength ?? null;
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const m = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.text);
    return m.result?.result?.value;
  };
  const waitFor = async (expression, timeout = 60_000) => {
    const deadline = Date.now() + timeout;
    do {
      if (await evaluate(expression)) return true;
      await sleep(300);
    } while (Date.now() < deadline);
    return false;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  for (const c of (loginRes.headers.getSetCookie?.() ?? []).map((raw) => raw.split(";")[0])) {
    const i = c.indexOf("=");
    await send("Network.setCookie", { name: c.slice(0, i), value: c.slice(i + 1), domain: "127.0.0.1", path: "/" });
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });

  // ---- N 组：正文围栏 ----
  requests.length = 0;
  await send("Page.navigate", { url: `${base}/pages/${noteId}` });
  const fellBack = await waitFor(
    `(() => { const b = document.querySelectorAll('.reader-body .mermaid-box svg').length; const f = document.querySelectorAll('.reader-body .mermaid-fallback').length; return b >= 4 && f >= 1; })()`,
    90_000,
  );
  if (!fellBack) no("N-00 围栏页收敛", "90 秒内没等到「四张图 + 一处降级」，后续断言不可信");
  else ok("N-00 围栏页收敛");

  const svgCount = await evaluate(`document.querySelectorAll('.reader-body .mermaid-box svg').length`);
  svgCount >= 4 ? ok(`N-01 正常围栏画成 SVG`, `svg=${svgCount}`) : no("N-01 正常围栏画成 SVG", `实测 svg=${svgCount}`);

  const nodeText = await evaluate(`(() => {
    const s = document.querySelector('.reader-body .mermaid-box svg');
    const t = (s?.textContent ?? '');
    return [t.includes('探针甲节点'), t.includes('探针丙终点')].join(',');
  })()`);
  nodeText === "true,true" ? ok("N-02 节点文字进图") : no("N-02 节点文字进图", `甲/丙命中=${nodeText}`);

  const jsSame = await evaluate(`(() => {
    const src = ${JSON.stringify(JS_SRC)};
    const pre = [...document.querySelectorAll('.reader-body .md > pre')].find(p => p.textContent.includes('khProbe'));
    if (!pre) return 'NO_PRE';
    if (pre.closest('.mermaid-box') || pre.closest('.mermaid-fallback')) return 'IN_MERMAID_BOX';
    return pre.querySelector('code')?.textContent === src ? 'SAME' : 'DIFF';
  })()`);
  jsSame === "SAME" ? ok("N-03 非 mermaid 围栏逐字节不变") : no("N-03 非 mermaid 围栏逐字节不变", jsSame);

  const injection = await evaluate(`(() => {
    const boxes = [...document.querySelectorAll('.reader-body .mermaid-box')];
    const html = boxes.map(b => b.innerHTML).join('\\n');
    const els = boxes.flatMap(b => [...b.querySelectorAll('*')]);
    return JSON.stringify({
      live: els.filter(n => /^(IMG|SCRIPT|IFRAME|OBJECT|EMBED|LINK|FORM|INPUT|AUDIO|VIDEO)$/i.test(n.tagName)).map(n => n.tagName.toLowerCase()),
      evt: els.filter(n => [...n.attributes].some(a => /^on/i.test(a.name))).map(n => n.tagName.toLowerCase()),
      remote: els.flatMap(n => [...n.attributes]).filter(a => /^(src|href|xlink:href)$/i.test(a.name) && !a.value.startsWith('#')).map(a => a.value).slice(0, 4),
      svgBoxes: boxes.filter(b => b.querySelector('svg')).length,
      htmlTagSurvived: /<img|<script|<iframe|onerror=/i.test(html),
    });
  })()`);
  const inj = JSON.parse(injection);
  inj.live.length === 0 && inj.evt.length === 0 && !inj.htmlTagSurvived
    ? ok("N-04 strict + scrub 挡住标签注入", `svgBox=${inj.svgBoxes} live=${JSON.stringify(inj.live)} evt=${inj.evt.length}`)
    : no("N-04 strict + scrub 挡住标签注入", injection);
  inj.remote.length === 0
    ? ok("N-04b 图内不留外链引用", `svgBox=${inj.svgBoxes}`)
    : no("N-04b 图内不留外链引用", `残留 ${JSON.stringify(inj.remote)}`);
  const canary = requests.filter((r) => /kh-offsite\.invalid/.test(r.url));
  canary.length === 0 ? ok("N-04c 出站信标 0 次请求") : no("N-04c 出站信标 0 次请求", canary.map((r) => r.url).slice(0, 3).join(" | "));

  const syntax = await evaluate(`(() => {
    const f = [...document.querySelectorAll('.mermaid-fallback')].find(n => n.dataset.mermaidFallback === 'syntax');
    return f ? (f.querySelector('pre code')?.textContent ?? '').length : -1;
  })()`);
  syntax > 0 ? ok("N-05 语法错误降级成代码块", `源码仍在=${syntax} 字`) : no("N-05 语法错误降级成代码块", `实测=${syntax}`);

  const engineHits = requests.filter((r) => /viewer-assets\/mermaid\/mermaid\.min\.js/.test(r.url)).length;
  engineHits === 1 ? ok("N-06 引擎按需且仅一次", `围栏 5 段共用`) : no("N-06 引擎按需且仅一次", `实测请求 ${engineHits} 次`);

  const offsite = requests.map((r) => { try { return new URL(r.url); } catch { return null; } })
    .filter((u) => u && u.hostname !== "127.0.0.1" && u.hostname !== "localhost")
    .map((u) => u.href);
  offsite.length === 0 ? ok("N-07 站外请求 0 条", `本会话累计 ${requests.length} 条全在 127.0.0.1`)
    : no("N-07 站外请求 0 条", offsite.slice(0, 6).join(" | "));

  const inside = await evaluate(`!!document.querySelector('.reader-body .mermaid-box svg')`);
  inside ? ok("N-08 图形落在阅读区正文") : no("N-08 图形落在阅读区正文", "svg 不在 .reader-body 里");

  // ---- F 组：.mmd 文件页 ----
  await send("Page.navigate", { url: `${base}/pages/${smallPageId}` });
  const fileRendered = await waitFor(`!!document.querySelector('.reader-body .mermaid-box svg')`, 60_000);
  const fileText = fileRendered ? await evaluate(`document.querySelector('.reader-body .mermaid-box svg')?.textContent ?? ''`) : "";
  fileText.includes("文件页探针甲") && fileText.includes("文件页探针乙")
    ? ok("F-01 .mmd 文件页画成图")
    : no("F-01 .mmd 文件页画成图", `rendered=${fileRendered} text=${JSON.stringify(String(fileText).slice(0, 60))}`);

  const engineReqs = requests.filter((r) => /viewer-assets\/mermaid\/mermaid\.min\.js/.test(r.url));
  const repeat = engineReqs.slice(1);
  const cachedRepeat = repeat.filter((r) => r.cached === true || r.bytes === 0).length;
  engineReqs.length >= 2 && cachedRepeat === repeat.length
    ? ok("F-02 换文档后引擎走缓存（0 重复下载）", `请求 ${engineReqs.length} 次，其中缓存命中 ${cachedRepeat} 次`)
    : no("F-02 换文档后引擎走缓存（0 重复下载）", JSON.stringify(engineReqs.map((r) => ({ cached: r.cached, bytes: r.bytes }))));

  await send("Page.navigate", { url: `${base}/pages/${bigPageId}` });
  const oversize = await waitFor(`!!document.querySelector('.mermaid-fallback[data-mermaid-fallback="oversize"]')`, 30_000);
  const hint = oversize ? await evaluate(`document.querySelector('.mermaid-hint')?.textContent ?? ''`) : "";
  oversize && /64 KB/.test(hint) ? ok("F-03 超 64 KB 源码降级", hint) : no("F-03 超 64 KB 源码降级", `oversize=${oversize} hint=${JSON.stringify(hint)}`);
  const bigOffsite = requests.map((r) => { try { return new URL(r.url); } catch { return null; } })
    .filter((u) => u && u.hostname !== "127.0.0.1" && u.hostname !== "localhost").length;
  bigOffsite === 0 ? ok("F-04 全程站外请求仍 0 条") : no("F-04 全程站外请求仍 0 条", `${bigOffsite} 条`);
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  for (const id of madePages) {
    await fetch(`${base}/pages/${id}`, { method: "DELETE", headers: H }).catch(() => {});
  }
  await fetch(`${base}/pages/bulk-purge`, {
    method: "POST",
    headers: { ...H, "content-type": "application/json" },
    body: JSON.stringify({ ids: madePages }),
  }).catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
