// 375×667 版式验收：无头 Edge + CDP 测量横向溢出，并读简洁模式能力入口。
// Windows 侧运行：node tools/probe-mobile.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9300 + (process.pid % 400);
const W = 375, H = 667;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[probe-mobile]", ...a);
setTimeout(() => { log("watchdog 90s"); process.exit(2); }, 90_000).unref();

async function login() {
  const r = await fetch(`${apiBase}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  const cookies = r.headers.getSetCookie?.() ?? [];
  return cookies.map((c) => c.split(";")[0]);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function main() {
  log("login", apiBase);
  const cookiePairs = await login();
  const cookies = cookiePairs.map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-mobile-"));
  log("edge port", PORT, "profile", profile);
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    `--window-size=${W},${H}`, `--force-device-scale-factor=1`, "about:blank",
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
        if (targets.some((t) => t.type === "page")) break;
      } catch {}
    }
    const page = targets?.find((t) => t.type === "page");
    if (!page) throw new Error("no page target");
    log("ws", page.webSocketDebuggerUrl);
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("ws open timeout")), 10_000);
      ws.addEventListener("open", () => { clearTimeout(t); res(); });
      ws.addEventListener("error", (e) => { clearTimeout(t); rej(new Error(`ws error ${e.message ?? ""}`)); });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: true });
    for (const c of cookies) await cdp.send("Network.setCookie", c);
    await cdp.send("Page.enable");
    log("navigating");

    const probe = async (path, selector) => {
      await cdp.send("Page.navigate", { url: `${base}${path}` });
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        const r = await cdp.send("Runtime.evaluate", {
          expression: `document.readyState === "complete" && !!document.querySelector(${JSON.stringify(selector)})`,
          returnByValue: true,
        });
        if (r.result.value) break;
      }
      await sleep(600);
      const r = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const de = document.documentElement;
          const nav = document.querySelector('header')?.innerText ?? '';
          return {
            iw: window.innerWidth, ih: window.innerHeight,
            sw: de.scrollWidth, sh: de.scrollHeight,
            overflowX: de.scrollWidth > window.innerWidth + 1,
            nav: nav.replace(/\\n/g, ' | ').slice(0, 160),
            modeLinks: /简洁模式|工作台模式/.test(nav),
            maint: /维护/.test(nav),
            controls: [...document.querySelectorAll('button,a,[role=tab],input,textarea')]
              .map((e) => (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || '').trim())
              .filter(Boolean).slice(0, 40),
            body: document.body.innerText.replace(/\\n/g, ' | ').slice(0, 400)
          };
        })()`,
        returnByValue: true,
      });
      return r.result.value;
    };

    const simple = await probe("/simple", "main");
    const admin = await probe("/admin", "main");
    const hay = (p) => [p.body, p.nav, ...(p.controls ?? [])].join(" | ");
    const entries = ["问答", "找文件", "上传"].filter((k) => hay(simple).includes(k));
    const out = { viewport: `${W}x${H}`, simple, admin, entries, pass: false, reasons: [] };
    if (simple.iw > W + 1) out.reasons.push(`simple innerWidth=${simple.iw}`);
    if (admin.iw > W + 1) out.reasons.push(`admin innerWidth=${admin.iw}`);
    if (simple.overflowX) out.reasons.push("simple 横向溢出");
    if (admin.overflowX) out.reasons.push("admin 横向溢出");
    if (!hay(simple).includes("上传") && !hay(simple).includes("上传文件")) out.reasons.push("简洁模式缺上传入口");
    if (!/问知识库|发送/.test(hay(simple))) out.reasons.push("简洁模式缺提问入口");
    if (!(simple.controls ?? []).some((c) => c === "维护模式")) out.reasons.push("管理员看不到维护入口");
    out.pass = out.reasons.length === 0;
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });