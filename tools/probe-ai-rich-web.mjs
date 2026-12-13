// Web 端 AI 富文本渲染验收（Windows 侧运行）：在阅读页用与问答气泡相同的 Markdown 组件，
// 断言行内/块级公式由 KaTeX 渲染、mermaid 围栏画出 SVG、价格里的 $ 不被误当公式。
// 用法：node tools/probe-ai-rich-web.mjs <pageId> [baseUrl] [apiBaseViaWeb]
// apiBaseViaWeb 指经 :5173 反代的可达地址（Windows 侧直连 WSL :4000 不通）。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pageId = process.argv[2];
const base = process.argv[3] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[4] ?? `${base}/api/v1`;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9900 + (process.pid % 300);
const OUT = "var/ai-rich-web";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

async function login() {
  const r = await fetch(`${apiBase}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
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
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, 20_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const stateExpr = `(() => {
  const md = document.querySelector('.reader-body .md');
  const katex = document.querySelectorAll('.reader-body .katex').length;
  const inline = document.querySelectorAll('.reader-body .md-math-inline .katex').length;
  const display = document.querySelectorAll('.reader-body .katex-display').length;
  const fallback = document.querySelectorAll('.reader-body .math-fallback').length;
  const mermaidSvg = document.querySelectorAll('[data-mermaid-rendered="1"] svg').length;
  const mermaidBad = document.querySelectorAll('[data-mermaid-fallback="syntax"], [data-mermaid-fallback="engine"], [data-mermaid-fallback="timeout"]').length;
  return {
    ready: !!md,
    katex, inline, display, fallback, mermaidSvg, mermaidBad,
    currencyKept: (md ? md.innerText : '').includes('$5 和 $6'),
    text: md ? md.innerText.slice(0, 200) : '',
  };
})()`;

async function main() {
  if (!pageId) throw new Error("缺少 pageId");
  const cookies = (await login()).map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-ai-rich-"));
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    "--window-size=1280,900", "about:blank",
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
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("ws open timeout")), 10_000);
      ws.addEventListener("open", () => { clearTimeout(t); res(); });
      ws.addEventListener("error", (e) => { clearTimeout(t); rej(new Error(`ws error ${e.message ?? ""}`)); });
    });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    for (const c of cookies) await cdp.send("Network.setCookie", c);
    const evalJs = async (expression) =>
      (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;

    await cdp.send("Page.navigate", { url: `${base}/pages/${pageId}` });
    let state = null;
    for (let i = 0; i < 100; i++) {
      await sleep(250);
      state = await evalJs(stateExpr);
      if (state?.ready && state.katex >= 3 && state.mermaidSvg > 0) break;
    }
    mkdirSync(OUT, { recursive: true });
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(OUT, "reader.png"), Buffer.from(shot.data, "base64"));

    const reasons = [];
    const expect = (name, cond, msg) => { if (!cond) reasons.push(`${name}: ${msg}`); };
    expect("katex-inline", (state?.inline ?? 0) >= 2, `行内公式只渲染了 ${state?.inline} 个`);
    expect("katex-display", (state?.display ?? 0) >= 1, "块级公式未渲染");
    expect("katex-fallback", (state?.fallback ?? 1) === 0, "仍有公式回落为纯文本");
    expect("mermaid-svg", (state?.mermaidSvg ?? 0) >= 1, "mermaid 未画出 SVG");
    expect("mermaid-failed", (state?.mermaidBad ?? 1) === 0, "mermaid 降级/失败");
    expect("currency-kept", state?.currencyKept === true, "$5/$6 价格文本被误渲染");

    const out = { pageId, state, shot: join(OUT, "reader.png"), pass: reasons.length === 0, reasons };
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
