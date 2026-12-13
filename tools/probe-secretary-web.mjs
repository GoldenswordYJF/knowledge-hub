// 小秘书 S1 Web 验收（Windows 侧运行）：经 :5173 反代登录建夹具，headless Edge 断言
// 列表分组落位（逾期/今天/无日期，按 data-group 内的 data-task-id 逐条判定）、「前置 N」、
// 详情关系区（前置任务/后置任务 + 前置标题），并留截图。
// 用法：node tools/probe-secretary-web.mjs [baseUrl] [apiBaseViaWeb]
// apiBaseViaWeb 指经 :5173 反代的可达地址（Windows 侧直连 WSL :4000 不通）。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? `${base}/api/v1`;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9900 + (process.pid % 300);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT = join(ROOT, "var", "secretary-s1");
const TAG = `SEC-WEB-${Date.now().toString(36)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

const jar = [];
async function login() {
  const r = await fetch(`${apiBase}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  for (const c of r.headers.getSetCookie?.() ?? []) jar.push(c.split(";")[0]);
}
const csrf = () => jar.find((c) => c.startsWith("kh_csrf="))?.split("=")[1] ?? "";
async function api(path, method = "GET", body) {
  const token = csrf();
  const r = await fetch(`${apiBase}${path}`, {
    method,
    // DELETE 没有 body 也要带 CSRF，否则服务端 403（清理会被静默吞掉）。
    headers: {
      cookie: jar.join("; "),
      ...(token ? { "x-csrf-token": token } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

// 列出未删除任务里标题以 SEC-WEB- 开头的残留（分页取满 5 页足够）。
async function listLeaks() {
  const leaks = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({ limit: "100" });
    if (cursor) q.set("cursor", cursor);
    const r = await api(`/secretary/tasks?${q}`);
    for (const t of r.items ?? []) {
      if (String(t.title ?? "").startsWith("SEC-WEB-")) leaks.push(t);
    }
    cursor = r.nextCursor ?? null;
    if (!cursor) break;
  }
  return leaks;
}

// 预清理：上一轮泄漏的 SEC-WEB-* 会污染分组（nodate/later 多出行），建夹具前先经 API 删净。
async function purgeLeaks() {
  const removed = [];
  const errors = [];
  let leaks;
  try {
    leaks = await listLeaks();
  } catch (e) {
    return { removed, errors: [`预清理列取失败：${e.message}`] };
  }
  for (const t of leaks) {
    try {
      await api(`/secretary/tasks/${t.id}`, "DELETE");
      removed.push(t.title);
    } catch (e) {
      errors.push(`预清理删除 ${t.id}: ${e.message}`);
    }
  }
  return { removed, errors };
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: done, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : done(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((done, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, 20_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); done(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

// 六个分组容器是否渲染由数据驱动（Secretary.tsx 里 groupTasks 会滤掉空组），
// 所以不能只断言「分组键存在」，必须看每条夹具落在哪个 data-group 里。
const stateExpr = `(() => ({
  ready: !!document.querySelector('[data-testid="secretary-page"]'),
  groups: Array.from(document.querySelectorAll('[data-group]')).map((el) => ({
    key: el.getAttribute('data-group'),
    collapsed: el.getAttribute('data-collapsed'),
    rows: el.querySelectorAll('[data-task-id]').length,
    ids: Array.from(el.querySelectorAll('[data-task-id]')).map((r) => r.getAttribute('data-task-id')),
  })),
  text: document.body.innerText,
}))()`;
const rowExpr = (id) => `(() => {
  const el = document.querySelector('[data-task-id="${id}"]');
  return el ? el.innerText : '';
})()`;

async function main() {
  await login();
  const preClean = await purgeLeaks();
  const reasons = [];
  const cleanupErrors = [...preClean.errors];
  const ids = [];
  let list = null;
  let rowA = "";
  let detail = null;

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 0, 0, 0);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 9, 0, 0, 0);
  const profile = mkdtempSync(join(tmpdir(), "kh-sec-web-"));
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    "--window-size=1280,900", "about:blank",
  ], { stdio: "ignore" });
  // spawn 失败（浏览器没装）只发 error 事件；不接就会变成未捕获异常，finally 清理也跑不到。
  let edgeError = null;
  edge.on("error", (e) => { edgeError = e; });
  let ws;
  try {
    const A = await api("/secretary/tasks", "POST", { title: `${TAG}-A`, dueAt: yesterday.toISOString() });
    ids.push(A.id);
    const B = await api("/secretary/tasks", "POST", { title: `${TAG}-B`, dueAt: today.toISOString() });
    ids.push(B.id);
    const C = await api("/secretary/tasks", "POST", { title: `${TAG}-C` });
    ids.push(C.id);
    await api(`/secretary/tasks/${A.id}/dependencies`, "PUT", { dependsOn: [B.id] });

    let targets;
    for (let i = 0; i < 60; i++) {
      if (edgeError) throw new Error(`Edge 启动失败：${edgeError.message}`);
      await sleep(250);
      try {
        targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        if (targets.some((t) => t.type === "page")) break;
      } catch {}
    }
    const page = targets?.find((t) => t.type === "page");
    if (!page) throw new Error("no page target");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("ws open timeout")), 10_000);
      ws.addEventListener("open", () => { clearTimeout(t); res(); });
      ws.addEventListener("error", (e) => { clearTimeout(t); rej(new Error(`ws error ${e.message ?? ""}`)); });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    for (const c of jar) {
      const i = c.indexOf("=");
      await cdp.send("Network.setCookie", { name: c.slice(0, i), value: c.slice(i + 1), domain: "127.0.0.1", path: "/" });
    }
    const evalJs = async (expression) =>
      (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;

    mkdirSync(OUT, { recursive: true });
    await cdp.send("Page.navigate", { url: `${base}/secretary` });
    for (let i = 0; i < 100; i++) {
      await sleep(250);
      list = await evalJs(stateExpr);
      const loadedRows = (list?.groups ?? []).reduce((n, g) => n + g.rows, 0);
      rowA = await evalJs(rowExpr(A.id));
      if (list?.ready && loadedRows >= 3 && rowA) break;
    }
    const shot1 = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(OUT, "list.png"), Buffer.from(shot1.data, "base64"));

    await cdp.send("Page.navigate", { url: `${base}/secretary/${A.id}` });
    for (let i = 0; i < 100; i++) {
      await sleep(250);
      detail = await evalJs(`(() => ({
        ready: !!document.querySelector('[data-testid="secretary-detail"]'),
        title: document.querySelector('[data-testid="secretary-detail"] input.field-title')?.value ?? '',
        relations: document.querySelector('[data-testid="relations"]')?.innerText ?? '',
        text: document.body.innerText,
      }))()`);
      if (detail?.ready && detail.relations) break;
    }
    const shot2 = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(OUT, "detail.png"), Buffer.from(shot2.data, "base64"));
  } catch (e) {
    reasons.push(`探针异常：${e.message}`);
  } finally {
    try { ws?.close(); } catch {}
    if (edge.pid) {
      try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    }
    setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
    // 清理失败一律记入 cleanupErrors，最终进 reasons 并让退出码非 0（不再静默吞掉）。
    if (ids.length) {
      await api(`/secretary/tasks/${ids[0]}/dependencies`, "PUT", { dependsOn: [] })
        .catch((e) => cleanupErrors.push(`清依赖失败 ${ids[0]}: ${e.message}`));
    }
    for (const taskId of ids) {
      await api(`/secretary/tasks/${taskId}`, "DELETE")
        .catch((e) => cleanupErrors.push(`删除失败 ${taskId}: ${e.message}`));
    }
    try {
      const left = await listLeaks();
      if (left.length) cleanupErrors.push(`清理后仍残留 ${left.length} 条：${left.map((t) => t.title).join(", ")}`);
    } catch (e) {
      cleanupErrors.push(`清理后复核失败：${e.message}`);
    }
  }

  for (const e of cleanupErrors) reasons.push(`清理失败：${e}`);
  const groupOf = (id) => (list?.groups ?? []).find((g) => (g.ids ?? []).includes(id));
  const expectIn = (id, key, label) => {
    const g = groupOf(id);
    if (!g) reasons.push(`${label} 不在任何分组（应落在 ${key}）`);
    else if (g.key !== key) reasons.push(`${label} 落在 ${g.key}，应落在 ${key}`);
    else if ((g.rows ?? 0) < 1) reasons.push(`分组 ${key} 行数为 0`);
  };
  const rows = (list?.groups ?? []).reduce((n, g) => n + g.rows, 0);
  if (!list?.ready) reasons.push("列表页未渲染");
  expectIn(ids[0], "overdue", "A（昨天 09:00）");
  expectIn(ids[1], "today", "B（今天 23:00）");
  expectIn(ids[2], "nodate", "C（无日期）");
  if (rows < 3) reasons.push(`行数不足：${rows}`);
  if (!rowA.includes("前置 1")) reasons.push(`A 行未显示「前置 1」：${JSON.stringify(rowA.slice(0, 120))}`);
  if (!detail?.ready) reasons.push("详情页未渲染");
  if (detail?.title !== `${TAG}-A`) reasons.push(`详情标题不符：${detail?.title ?? ""}`);
  for (const t of ["前置任务", "后置任务"]) if (!detail?.relations.includes(t)) reasons.push(`关系区缺少「${t}」`);
  if (!detail?.relations.includes(`${TAG}-B`)) reasons.push("关系区缺少前置标题");

  console.log(JSON.stringify({
    pass: reasons.length === 0, reasons, groups: list?.groups ?? [], rows,
    rowA: rowA.slice(0, 160), detailTitle: detail?.title ?? "",
    preCleanRemoved: preClean.removed.length, preCleanTitles: preClean.removed,
    cleanupErrors,
    shots: [join(OUT, "list.png"), join(OUT, "detail.png")],
  }, null, 2));
  process.exitCode = reasons.length ? 1 : 0;
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
