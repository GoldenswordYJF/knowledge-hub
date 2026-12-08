// 白名单快速处理 UI 探针：用 CDP 拦截抓取/设置接口，不修改线上白名单、不创建页面。
// Windows 侧运行：node tools/probe-crawl-whitelist-ui.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9400 + (process.pid % 400);
const OUT = "var/crawl-whitelist-ui";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.error("[probe-crawl-whitelist-ui]", ...args);
const watchdog = setTimeout(() => { log("watchdog 120s"); process.exit(2); }, 120_000);

async function login() {
  const response = await fetch(`${apiBase}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
  });
  if (!response.ok) throw new Error(`login ${response.status}`);
  return (response.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(";")[0]);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
      }
    });
  }
  on(method, listener) {
    const listeners = this.listeners.get(method) ?? [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout ${method}`));
      }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const state = {
  mode: "cancel",
  whitelist: ["existing.example"],
  crawls: [],
  clips: [],
  appends: [],
  nonAdminMe: null,
};
const now = new Date().toISOString();
const settingsPayload = () => ({
  registration: "closed",
  upload: { maxMb: 50 },
  crawl: { whitelist: state.whitelist },
  public: { requireApproval: true },
  retention: { days: 30 },
  graph: { crossSpace: false },
  updatedAt: {},
});
const item = (url) => ({
  pageId: "0195f4d2-6f70-7d31-9c6a-111111111111",
  jobId: "0195f4d2-6f70-7d31-9c6a-222222222222",
  title: "白名单 UI 探针",
  url,
});
const blocked = (urls) => ({
  items: [],
  rejected: urls.map((url) => ({
    url,
    code: "CRAWL_HOST_NOT_ALLOWED",
    message: `域名不在抓取白名单：${new URL(url).hostname}`,
  })),
});
const pagePayload = () => ({
  id: item("https://blocked.example/").pageId,
  spaceId: "0195f4d2-6f70-7d31-9c6a-333333333333",
  parentId: null,
  type: "webclip",
  title: "白名单 UI 探针",
  status: "draft",
  publicState: "private",
  revision: 1,
  indexVersion: 0,
  content: { schema: "webclip-v1", status: "ready", url: "https://blocked.example/", markdown: "探针正文" },
  updatedAt: now,
  myLevel: "editor",
});

async function fulfill(cdp, requestId, status, payload) {
  await cdp.send("Fetch.fulfillRequest", {
    requestId,
    responseCode: status,
    responseHeaders: [{ name: "content-type", value: "application/json; charset=utf-8" }],
    body: Buffer.from(JSON.stringify(payload)).toString("base64"),
  });
}

async function main() {
  const cookiePairs = await login();
  const meResponse = await fetch(`${apiBase}/auth/me`, { headers: { cookie: cookiePairs.join("; ") } });
  if (!meResponse.ok) throw new Error(`auth/me ${meResponse.status}`);
  const adminMe = await meResponse.json();
  state.nonAdminMe = { ...adminMe, user: { ...adminMe.user, isSystemAdmin: false } };

  const profile = mkdtempSync(join(tmpdir(), "kh-crawl-whitelist-ui-"));
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    "--window-size=1280,800", "about:blank",
  ], { stdio: "ignore" });
  const stop = () => {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
  };

  try {
    let targets;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try {
        targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        if (targets.some((target) => target.type === "page")) break;
      } catch {}
    }
    const page = targets?.find((target) => target.type === "page");
    if (!page) throw new Error("no page target");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws open timeout")), 10_000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws open failed")); });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    cdp.on("Runtime.exceptionThrown", (event) => log("browser exception", JSON.stringify(event.exceptionDetails)));
    cdp.on("Runtime.consoleAPICalled", (event) => {
      if (event.type === "error") log("browser console", event.args.map((arg) => arg.value ?? arg.description).join(" "));
    });
    for (const pair of cookiePairs) {
      const index = pair.indexOf("=");
      await cdp.send("Network.setCookie", {
        name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/",
      });
    }

    cdp.on("Fetch.requestPaused", (event) => {
      void (async () => {
        const { requestId, request } = event;
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;
        const body = request.postData ? JSON.parse(request.postData) : null;
        if (path === "/api/v1/admin/settings/crawl-whitelist" && method === "POST") {
          state.appends.push(body);
          for (const host of body.hosts) {
            if (!state.whitelist.includes(host)) state.whitelist.push(host);
          }
          await fulfill(cdp, requestId, 200, { ...settingsPayload(), changes: [] });
        } else if (path === "/api/v1/crawls" && method === "POST") {
          state.crawls.push(body);
          if (state.mode === "empty") {
            await fulfill(cdp, requestId, 400, {
              error: { code: "BAD_REQUEST", message: "抓取白名单为空，请先在「系统参数」中添加允许抓取的域名" },
            });
          } else if (state.mode === "partial" && state.crawls.length === 2) {
            await fulfill(cdp, requestId, 202, {
              items: [item(body.urls[0])],
              rejected: blocked([body.urls[1]]).rejected,
            });
          } else if (state.crawls.length === 1 || state.mode === "retry-blocked") {
            await fulfill(cdp, requestId, 202, blocked(body.urls));
          } else {
            await fulfill(cdp, requestId, 202, { items: [item(body.urls[0])], rejected: [] });
          }
        } else if (path === "/api/v1/clips" && method === "POST") {
          state.clips.push(body);
          if (state.mode === "space-switch" && state.clips.length === 1) await sleep(400);
          if (state.clips.length === 1 || state.mode === "retry-blocked") {
            await fulfill(cdp, requestId, 202, blocked([body.url]));
          } else {
            await fulfill(cdp, requestId, 202, { items: [item(body.url)], rejected: [] });
          }
        } else if (path === "/api/v1/auth/me" && state.mode === "nonadmin") {
          await fulfill(cdp, requestId, 200, state.nonAdminMe);
        } else if (/^\/api\/v1\/pages\/[^/]+\/related$/.test(path)) {
          await fulfill(cdp, requestId, 200, { items: [] });
        } else if (/^\/api\/v1\/pages\/[^/]+$/.test(path)) {
          await fulfill(cdp, requestId, 200, pagePayload());
        } else if (/^\/api\/v1\/jobs\/[^/]+$/.test(path)) {
          await fulfill(cdp, requestId, 200, {
            id: path.split("/").at(-1), pageId: item("").pageId, kind: "crawl", status: "queued",
            parser: null, attempts: 0, errorCode: null, errorMessage: null, createdAt: now, finishedAt: null,
          });
        } else {
          await cdp.send("Fetch.continueRequest", { requestId });
        }
      })().catch((error) => log(`intercept ${request.requestId}: ${error.message}`));
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${new URL(base).origin}/api/v1/*`, requestStage: "Request" }] });

    const evaluate = async (expression) => {
      const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (read, timeout = 12_000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const value = await read();
        if (value) return value;
        await sleep(100);
      }
      throw new Error("waitFor timeout");
    };
    const reset = (mode) => {
      state.mode = mode;
      state.whitelist = ["existing.example"];
      state.crawls = [];
      state.clips = [];
      state.appends = [];
    };
    const open = async (path, selector) => {
      await cdp.send("Page.navigate", { url: `${base}${path}` });
      await waitFor(() => evaluate(`!!document.querySelector(${JSON.stringify(selector)}) && document.readyState === 'complete'`));
    };
    const click = async (selector, text) => {
      const clicked = await evaluate(`(() => {
        const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const node = nodes.find((n) => n.textContent.trim() === ${JSON.stringify(text)} || n.getAttribute('aria-label') === ${JSON.stringify(text)});
        if (!node) return false;
        node.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`click not found: ${selector} ${text}`);
    };
    const dialog = () => evaluate(`(() => {
      const node = document.querySelector('.crawl-whitelist-dialog');
      return node ? { text: node.textContent, hosts: [...node.querySelectorAll('.crawl-whitelist-hosts code')].map((n) => n.textContent), confirmDisabled: [...node.querySelectorAll('button')].find((b) => b.textContent.includes('加入并重试'))?.disabled } : null;
    })()`);
    const setPrompt = (value) => evaluate(`window.prompt = () => ${JSON.stringify(value)}; true`);
    const shot = async (name) => {
      mkdirSync(OUT, { recursive: true });
      const result = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(`${OUT}/${name}.png`, Buffer.from(result.data, "base64"));
    };

    const out = { pass: false, cases: {}, reasons: [] };
    const check = (id, value, condition, message) => {
      out.cases[id] = value;
      if (!condition) out.reasons.push(`${id}: ${message}`);
    };

    reset("cancel");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    const batchUrls = ["https://blocked.example/a", "https://second.example/b", "https://blocked.example/a"];
    await setPrompt(batchUrls.join("\n"));
    await click("button", "抓取网页");
    try {
      await waitFor(dialog);
    } catch (error) {
      log("first dialog state", JSON.stringify(state));
      log("body", await evaluate("document.body.innerText"));
      await shot("debug-first-dialog");
      throw error;
    }
    let view = await dialog();
    check("CWL-01", view, JSON.stringify(view.hosts) === JSON.stringify(["blocked.example", "second.example"]), "批量拒绝域名未去重");
    await shot("workbench-rejected");
    await click(".crawl-whitelist-dialog button", "取消");
    await waitFor(async () => !(await dialog()));
    check("CWL-02", { appends: state.appends.length }, state.appends.length === 0, "取消仍写入白名单");

    reset("confirm");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    await setPrompt(batchUrls.join("\n"));
    await click("button", "抓取网页");
    await waitFor(dialog);
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.crawls.length === 2 && state.appends.length === 1);
    await waitFor(async () => !(await dialog()));
    check("CWL-03", { append: state.appends[0], whitelist: state.whitelist, retry: state.crawls[1] },
      JSON.stringify(state.appends[0].hosts) === JSON.stringify(["blocked.example", "second.example"]) &&
      JSON.stringify(state.whitelist) === JSON.stringify(["existing.example", "blocked.example", "second.example"]) &&
      JSON.stringify(state.crawls[1].urls) === JSON.stringify(["https://blocked.example/a", "https://second.example/b"]),
      "确认后未原子追加白名单或未仅重试被拒绝链接");

    reset("empty");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    await setPrompt("https://empty.example/page");
    await click("button", "抓取网页");
    await waitFor(dialog);
    view = await dialog();
    check("CWL-04", view, view.hosts?.[0] === "empty.example", "空白名单 400 未进入加白名单弹窗");
    await click(".crawl-whitelist-dialog button", "取消");

    reset("retry-blocked");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    await setPrompt("https://retry.example/page");
    await click("button", "抓取网页");
    await waitFor(dialog);
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.crawls.length === 2 && state.appends.length === 1);
    await waitFor(async () => (await dialog())?.text.includes("仍未通过白名单校验"));
    view = await dialog();
    check("CWL-05", view, !!view && view.text.includes("仍未通过白名单校验"), "重试仍拒绝时未保留弹窗和错误");
    await click(".crawl-whitelist-dialog button", "取消");

    reset("confirm");
    await open("/simple", ".simple-page");
    await waitFor(() => evaluate(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '剪藏网页')`));
    await setPrompt("https://simple.example/page");
    await click("button", "剪藏网页");
    await waitFor(dialog);
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.clips.length === 2 && state.appends.length === 1);
    await waitFor(async () => !(await dialog()));
    check("CWL-06", { append: state.appends[0], whitelist: state.whitelist, retry: state.clips[1] },
      JSON.stringify(state.appends[0].hosts) === JSON.stringify(["simple.example"]) &&
      JSON.stringify(state.whitelist) === JSON.stringify(["existing.example", "simple.example"]) &&
      state.clips[1].url === "https://simple.example/page", "简洁模式未自动重试");

    reset("partial");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    await setPrompt("https://partial-a.example/a\nhttps://partial-b.example/b");
    await click("button", "抓取网页");
    await waitFor(dialog);
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.crawls.length === 2 && state.appends.length === 1);
    await waitFor(async () => (await dialog())?.text.includes("仍未通过白名单校验"));
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.crawls.length === 3 && state.appends.length === 2);
    await waitFor(async () => !(await dialog()));
    check("CWL-08", { retry: state.crawls[2] },
      JSON.stringify(state.crawls[2].urls) === JSON.stringify(["https://partial-b.example/b"]),
      "部分重试后仍提交已成功链接");

    reset("space-switch");
    await open("/simple", ".simple-page");
    await waitFor(() => evaluate(`!!document.querySelector('.upload-status select')`));
    const spaceOptions = await evaluate(`[...document.querySelectorAll('.upload-status select option')].map((o) => o.value)`);
    await setPrompt("https://space.example/page");
    await click("button", "剪藏网页");
    await evaluate(`(() => {
      const select = document.querySelector('.upload-status select');
      select.value = ${JSON.stringify(spaceOptions[1])};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(dialog);
    await click(".crawl-whitelist-dialog button", "加入并重试");
    await waitFor(() => state.clips.length === 2 && state.appends.length === 1);
    await waitFor(async () => !(await dialog()));
    check("CWL-09", { first: state.clips[0], retry: state.clips[1], switchedTo: spaceOptions[1] },
      state.clips[0].spaceId === state.clips[1].spaceId && state.clips[1].spaceId !== spaceOptions[1],
      "请求中切换空间导致重试误投");

    reset("nonadmin");
    await open("/", ".wb-root");
    await waitFor(() => evaluate(`!!document.querySelector('button[aria-label="抓取网页"]')`));
    await setPrompt("https://permission.example/page");
    await click("button", "抓取网页");
    await waitFor(dialog);
    view = await dialog();
    check("CWL-07", view, view.confirmDisabled === true && view.text.includes("仅系统管理员"), "非系统管理员未显示权限提示或按钮未禁用");
    await shot("nonadmin-permission");
    await click(".crawl-whitelist-dialog button", "取消");

    out.pass = out.reasons.length === 0;
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/result.json`, JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out, null, 2));
    if (!out.pass) process.exitCode = 1;
  } finally {
    stop();
    clearTimeout(watchdog);
  }
}

main().catch((error) => { log(error.stack ?? error.message); process.exitCode = 1; });
