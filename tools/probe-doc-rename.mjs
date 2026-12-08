// 文档重命名 + AI 推荐名字验收：API 真跑（建临时笔记→推荐→改名→校验→清理），UI 真点（文档管理弹窗→AI 推荐→保存/取消）。
// 只改自建临时页，跑完软删 + 彻底清除；不触碰既有文档与设置。
// Windows 侧运行：node tools/probe-doc-rename.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9700 + (process.pid % 300);
const OUT = "var/doc-rename-ui";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.error("[probe-doc-rename]", ...args);
const pass = [];
const fail = [];
const ok = (id, detail) => { console.log(`PASS ${id} ${detail ?? ""}`); pass.push(id); };
const no = (id, detail) => { console.log(`FAIL ${id} ${detail ?? ""}`); fail.push(id); };
const watchdog = setTimeout(() => { log("watchdog 240s"); process.exit(2); }, 240_000);

let cookie = "";
let csrf = "";
const suggestCalls = [];

/** suggest-title 限频 6/分/用户；探针自身限速，避免连续复跑触发 429。 */
async function suggestGate() {
  for (;;) {
    const now = Date.now();
    while (suggestCalls.length && now - suggestCalls[0] > 61_000) suggestCalls.shift();
    if (suggestCalls.length < 4) { suggestCalls.push(now); return; }
    const wait = suggestCalls[0] + 61_000 - now;
    log(`suggest gate sleep ${wait}ms`);
    await sleep(wait);
  }
}

async function login() {
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${apiBase}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
    });
    if (r.ok) {
      const pairs = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
      cookie = pairs.join("; ");
      csrf = pairs.map((c) => c.match(/^kh_csrf=(.+)$/)?.[1]).find(Boolean) ?? "";
      return pairs;
    }
    if (r.status !== 429) throw new Error(`login ${r.status}`);
    const after = Number(r.headers.get("retry-after") ?? 0);
    await sleep(Math.max(1000, (Number.isFinite(after) ? after : 0) * 1000 + 500));
  }
  throw new Error("login 持续被限流");
}

async function req(path, init = {}) {
  const method = init.method ?? "GET";
  const headers = { cookie, "content-type": "application/json" };
  if (method !== "GET" && method !== "HEAD") headers["x-csrf-token"] = csrf;
  const r = await fetch(`${apiBase}${path}`, { ...init, headers });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, retryAfter: r.headers.get("retry-after") };
}

/** 服务端 6 次/分窗口不区分探针进程；连续复跑时按 Retry-After 等一轮再试。 */
async function postSuggestBody(body) {
  for (let i = 0; i < 3; i++) {
    const r = await req("/ai/suggest-title", { method: "POST", body: JSON.stringify(body) });
    if (r.status !== 429) return r;
    const wait = r.retryAfter ? Number(r.retryAfter) * 1000 + 1500 : 62_000;
    log(`api suggest 429, wait ${wait}ms`);
    await sleep(wait);
  }
  return req("/ai/suggest-title", { method: "POST", body: JSON.stringify(body) });
}
const postSuggest = (pageId) => postSuggestBody({ pageId });

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const stamp = Date.now().toString(36);
const tmpTitle = `重命名探针 ${stamp}`;
const tmpTitle2 = `重命名探针 B ${stamp}`;
const md = [
  "# 反无人机监测时延优化",
  "",
  "2026 年第三季度，端到端告警时延从 480ms 压到 41ms，主要靠边缘侧特征提取与时频联合检测。",
  "",
  "- 时延下降 91%",
  "- 虚警率从 6.2% 降到 1.1%",
  "- 部署 3 个站点，单站 8 路视频流",
  "",
  "这套方案的核心是把检测前置到边缘节点，再在中心侧做多源融合复核。",
].join("\n");

async function main() {
  const cookiePairs = await login();
  const spaces = (await req("/spaces")).body;
  const space = Array.isArray(spaces) ? spaces[0] : spaces?.items?.[0];
  if (!space?.id) throw new Error("no space");

  const created = await req("/pages", {
    method: "POST",
    body: JSON.stringify({ spaceId: space.id, title: tmpTitle, content: { markdown: md } }),
  });
  if (created.status !== 201) throw new Error(`create page ${created.status} ${JSON.stringify(created.body)}`);
  const pageId = created.body.id;

  const empty = await req("/pages", {
    method: "POST",
    body: JSON.stringify({ spaceId: space.id, title: `空笔记 ${stamp}`, content: { markdown: "" } }),
  });
  const emptyId = empty.body?.id;
  if (!emptyId) throw new Error(`create empty page ${empty.status}`);

  const cleanup = async () => {
    for (const id of [pageId, emptyId]) {
      await req(`/pages/${id}`, { method: "DELETE" }).catch(() => undefined);
    }
    await req("/pages/bulk-purge", { method: "POST", body: JSON.stringify({ ids: [pageId, emptyId] }) }).catch(() => undefined);
  };

  let edge = null;
  let stop = () => {};
  try {
    // ---- A. API 层 ----
    await suggestGate();
    const t0 = Date.now();
    const sug = await postSuggest(pageId);
    const ms = Date.now() - t0;
    const title = sug.body?.title ?? "";
    if (sug.status === 201 && title && title.length <= 40 && sug.body.changed === true && sug.body.model) {
      ok("DRN-01", `suggest ${ms}ms title=${JSON.stringify(title)} model=${sug.body.model}`);
    } else {
      no("DRN-01", `${sug.status} ${ms}ms ${JSON.stringify(sug.body).slice(0, 300)}`);
    }
    if (sug.status === 201 && title) {
      const patched = await req(`/pages/${pageId}`, { method: "PATCH", body: JSON.stringify({ title }) });
      const got = await req(`/pages/${pageId}`);
      if (patched.status === 200 && got.status === 200 && got.body.title === title && patched.body.title === title) {
        ok("DRN-02", `renamed -> ${JSON.stringify(title)}`);
      } else {
        no("DRN-02", `patch=${patched.status} get=${got.status} ${JSON.stringify(got.body).slice(0, 200)}`);
      }
      // 还原标题，留给 UI 用例再次推荐（推荐结果与原文相关，标题变了不碍事，但保持初始态更直观）
      await req(`/pages/${pageId}`, { method: "PATCH", body: JSON.stringify({ title: tmpTitle }) });
    }
    const badPatch = await req(`/pages/${pageId}`, { method: "PATCH", body: JSON.stringify({ title: "" }) });
    if (badPatch.status === 400) ok("DRN-03", "empty title rejected 400");
    else no("DRN-03", `empty title patch ${badPatch.status} ${JSON.stringify(badPatch.body).slice(0, 200)}`);

    await suggestGate();
    const emptySug = await postSuggest(emptyId);
    const emptyCode = emptySug.body?.code ?? emptySug.body?.error?.code;
    if (emptySug.status === 409 && emptyCode === "PAGE_EMPTY") ok("DRN-04", "PAGE_EMPTY 409");
    else no("DRN-04", `${emptySug.status} ${JSON.stringify(emptySug.body).slice(0, 200)}`);

    const unauth = await fetch(`${apiBase}/ai/suggest-title`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pageId }),
    });
    const invalid = await postSuggestBody({ pageId: "not-a-uuid" });
    if (unauth.status === 401 && invalid.status === 400) ok("DRN-05", `unauth=${unauth.status} invalid=${invalid.status}`);
    else no("DRN-05", `unauth=${unauth.status} invalid=${invalid.status}`);

    // ---- B. UI 层 ----
    const profile = mkdtempSync(join(tmpdir(), "kh-doc-rename-"));
    edge = spawn(EDGE, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
      "--window-size=1280,900", "about:blank",
    ], { stdio: "ignore" });
    stop = () => {
      try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
      setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
    };
    let targets;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try {
        targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        if (targets.some((t) => t.type === "page")) break;
      } catch {}
    }
    const target = targets?.find((t) => t.type === "page");
    if (!target) throw new Error("no page target");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws open timeout")), 10_000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws open failed")); });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    const suggestStatuses = [];
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Network.responseReceived" && message.params.response.url.includes("/ai/suggest-title")) {
        suggestStatuses.push(message.params.response.status);
        log(`ui suggest status ${message.params.response.status}`);
      }
      if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
        log("browser console", message.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 400));
      }
    };
    ws.addEventListener("message", onMessage);
    for (const pair of cookiePairs) {
      const index = pair.indexOf("=");
      await cdp.send("Network.setCookie", {
        name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/",
      });
    }
    const evaluate = async (expression) => {
      const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (read, timeout = 20_000, label = "waitFor") => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = await read();
        if (value) return value;
        await sleep(100);
      }
      throw new Error(`${label} timeout`);
    };
    const shot = async (name) => {
      mkdirSync(OUT, { recursive: true });
      const result = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(`${OUT}/${name}.png`, Buffer.from(result.data, "base64"));
    };
    const rowExpr = (text) => `[...document.querySelectorAll('.table tbody tr')].find((r) => r.textContent.includes(${JSON.stringify(text)}))`;
    const clickIn = async (scopeExpr, selector, text) => {
      const clicked = await evaluate(`(() => {
        const scope = ${scopeExpr};
        if (!scope) return false;
        const node = [...scope.querySelectorAll(${JSON.stringify(selector)})]
          .find((n) => n.textContent.trim().includes(${JSON.stringify(text)}));
        if (!node) return false;
        node.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`click not found: ${selector} ${text}`);
    };
    const dialogView = () => evaluate(`(() => {
      const node = document.querySelector('.rename-dialog');
      if (!node) return null;
      const input = node.querySelector('input');
      const hint = node.querySelector('.rename-actions .hint');
      const save = [...node.querySelectorAll('button')].find((b) => b.type === 'submit');
      const suggest = [...node.querySelectorAll('.rename-actions button')][0];
      return { value: input?.value ?? null, hint: hint?.textContent ?? '', saveDisabled: !!save?.disabled, saveText: save?.textContent?.trim(), suggestText: suggest?.textContent?.trim() };
    })()`);

    await cdp.send("Page.navigate", { url: `${base}/admin?tab=docs` });
    await waitFor(() => evaluate(`${rowExpr(tmpTitle)} && document.querySelector('.rename-dialog') === null`), 30_000, "docs row");
    await clickIn(rowExpr(tmpTitle), "button", "重命名");
    const opened = await waitFor(dialogView, 5_000, "rename dialog");
    if (opened.value === tmpTitle && opened.hint.includes("AI 会阅读正文") && opened.saveDisabled === false) {
      ok("DRN-06", "dialog prefilled with original title");
    } else {
      no("DRN-06", JSON.stringify(opened));
    }

    await suggestGate();
    let hinted = null;
    for (let attempt = 0; attempt < 3 && !hinted; attempt++) {
      await clickIn(`document.querySelector('.rename-dialog')`, "button", "AI 推荐名字");
      try {
        hinted = await waitFor(async () => {
          const view = await dialogView();
          if (!view) return null;
          if (view.hint.includes("AI 推荐（")) return view;
          if (/过于频繁|RATE_LIMITED|限流/.test(view.hint)) return { rateLimited: true };
          return null;
        }, 60_000, "suggest result");
        if (hinted?.rateLimited) {
          log("ui suggest rate limited, wait 62s and retry");
          hinted = null;
          await sleep(62_000);
        }
      } catch (error) {
        log("suggest timeout, dialog view", JSON.stringify(await dialogView()));
        log("suggest statuses", JSON.stringify(suggestStatuses));
        log("body", (await evaluate("document.body.innerText")).slice(0, 800));
        await shot("debug-suggest-timeout");
        throw error;
      }
    }
    if (!hinted) throw new Error("suggest still rate limited after retries");
    const uiTitle = hinted.value ?? "";
    if (uiTitle.trim() && uiTitle.length <= 40 && hinted.hint.includes("AI 推荐（") && uiTitle !== tmpTitle) {
      ok("DRN-07", `ui suggest -> ${JSON.stringify(uiTitle)} | ${hinted.hint}`);
    } else {
      no("DRN-07", JSON.stringify(hinted));
    }
    await shot("dialog-suggested");

    if (uiTitle.trim() && uiTitle !== tmpTitle) {
      await clickIn(`document.querySelector('.rename-dialog')`, "button", "保存");
      await waitFor(async () => (await dialogView()) === null, 15_000, "dialog close after save");
      const got = await req(`/pages/${pageId}`);
      if (got.status === 200 && got.body.title === uiTitle.trim()) {
        ok("DRN-08", `saved ${JSON.stringify(got.body.title)}`);
      } else {
        no("DRN-08", `get ${got.status} ${JSON.stringify(got.body).slice(0, 200)}`);
      }
      await waitFor(() => evaluate(`!!(${rowExpr(uiTitle)})`), 15_000, "row updated");
      await shot("list-renamed");

      await clickIn(rowExpr(uiTitle), "button", "重命名");
      await waitFor(dialogView, 5_000, "reopen dialog");
      await clickIn(`document.querySelector('.rename-dialog')`, "button", "取消");
      await waitFor(async () => (await dialogView()) === null, 5_000, "dialog close after cancel");
      await sleep(300);
      const after = await req(`/pages/${pageId}`);
      if (after.status === 200 && after.body.title === uiTitle.trim()) ok("DRN-09", "cancel keeps title");
      else no("DRN-09", `title=${after.body?.title}`);
    } else {
      no("DRN-08", "skip: no suggested title");
      no("DRN-09", "skip: no suggested title");
    }
  } finally {
    stop();
    await cleanup();
    clearTimeout(watchdog);
  }

  console.log(JSON.stringify({ pass: pass.length, fail: fail.length, failed: fail }));
  if (fail.length) process.exitCode = 1;
}

main().catch((error) => { log(error.stack ?? error.message); process.exitCode = 1; });
