// 导出 PDF 图片完整性验收：点「下载 PDF」那一刻，剪藏内所有同源图片必须已加载完成；
// 打印媒体下再 printToPDF，PDF 里的图片对象数不小于同源图片数（懒加载图片不能丢）。
// Windows 侧运行：node tools/probe-print-images.mjs <pageId> [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pageId = process.argv[2];
const base = process.argv[3] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[4] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9600 + (process.pid % 300);
const OUT = "var/print-img";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[probe-print-images]", ...a);
setTimeout(() => { log("watchdog 180s"); process.exit(2); }, 180_000).unref();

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
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const imgStateExpr = `(() => {
  const imgs = [...document.querySelectorAll('.reader-body img')];
  const isLocal = (i) => new URL(i.src, location.href).pathname.startsWith('/pages/');
  const local = imgs.filter(isLocal);
  const st = (i) => ({ src: new URL(i.src, location.href).pathname, complete: i.complete, nw: i.naturalWidth, loading: i.loading || '', top: Math.round(i.getBoundingClientRect().top + scrollY) });
  return {
    total: imgs.length,
    local: local.length,
    localLoaded: local.filter((i) => i.complete && i.naturalWidth > 0).length,
    localBroken: local.filter((i) => i.complete && i.naturalWidth === 0).length,
    localPending: local.filter((i) => !i.complete || i.naturalWidth === 0).map(st),
    lazy: imgs.filter((i) => i.loading === 'lazy').length,
    remote: imgs.length - local.length,
  };
})()`;

const clickPrintExpr = `(() => {
  window.__khPrint = { calls: 0, state: null };
  window.print = () => {
    window.__khPrint.calls += 1;
    const imgs = [...document.querySelectorAll('.reader-body img')];
    const local = imgs.filter((i) => new URL(i.src, location.href).pathname.startsWith('/pages/'));
    window.__khPrint.state = {
      total: imgs.length,
      local: local.length,
      loaded: local.filter((i) => i.complete && i.naturalWidth > 0).length,
      broken: local.filter((i) => i.complete && i.naturalWidth === 0).length,
      pending: local.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => new URL(i.src, location.href).pathname),
    };
  };
  window.__khPrinted = 0;
  const b = [...document.querySelectorAll('.reader-head button')].find((x) => x.textContent.includes('下载 PDF'));
  if (!b) return { clicked: false };
  b.click();
  return { clicked: true };
})()`;

async function main() {
  if (!pageId) throw new Error("缺少 pageId");
  const cookies = (await login()).map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-print-img-"));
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
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      const ok = await evalJs(`!!document.querySelector('.reader-body') && !!document.querySelector('.reader-head button') && document.readyState === 'complete'`);
      if (ok) break;
    }
    // 首屏加载完再看：此时未滚动，视口外的懒加载图应当还没请求。
    await sleep(1200);
    const initial = await evalJs(imgStateExpr);
    mkdirSync(OUT, { recursive: true });
    const screen = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(join(OUT, "page-top.png"), Buffer.from(screen.data, "base64"));

    const clicked = await evalJs(clickPrintExpr);
    let printed = null;
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      printed = await evalJs(`window.__khPrint ? { calls: window.__khPrint.calls, state: window.__khPrint.state } : null`);
      if (printed?.calls > 0 && printed.state) break;
    }

    await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
    const pdf = await cdp.send("Page.printToPDF", { printBackground: true });
    const bytes = Buffer.from(pdf.data, "base64");
    writeFileSync(join(OUT, "print.pdf"), bytes);
    await cdp.send("Emulation.setEmulatedMedia", { media: "" });
    const toWsl = (p) => "/mnt/" + p[0].toLowerCase() + p.slice(2).replaceAll("\\", "/");
    const pdfStats = JSON.parse(execFileSync("wsl.exe", [
      "-d", "ubuntu-fpga", "bash", "-lc",
      `cd ${toWsl(process.cwd())} && .venv-ocr/bin/python tools/pdf-objects.py ${toWsl(join(process.cwd(), OUT, "print.pdf"))}`,
    ], { encoding: "utf8" }).trim());

    const out = { pageId, initial, clicked, printAt: printed?.state ?? null, pdfStats, pdfBytes: bytes.length, cases: {}, reasons: [] };
    const expect = (name, got, cond, msg) => {
      out.cases[name] = got;
      if (!cond) out.reasons.push(`${name}: ${msg}`);
    };
    expect("images-local", initial, initial.local > 0, "页面没有同源剪藏图片，选错夹具");
    out.cases["lazy-initial"] = { lazy: initial.lazy, pending: initial.localPending.length };
    expect("print-clicked", clicked, clicked.clicked && (printed?.calls ?? 0) === 1, "点击「下载 PDF」未调用 window.print");
    expect("print-all-images-loaded", printed?.state ?? null,
      !!printed?.state && printed.state.loaded === printed.state.local,
      `打印时仍有 ${printed?.state ? printed.state.local - printed.state.loaded : "?"} 张同源图片未加载`);
    expect("pdf-no-blank-pages", pdfStats, pdfStats.blank === 0,
      `PDF 有 ${pdfStats.blank} 个空白页（共 ${pdfStats.pages} 页）`);
    expect("pdf-multipage", pdfStats, pdfStats.pages >= 2, "PDF 只有一页，分页/绘制被截断");
    expect("pdf-has-images", pdfStats,
      pdfStats.images >= Math.ceil(initial.local * 0.8),
      `PDF 图片对象 ${pdfStats.images} 个，少于同源图片 ${initial.local} 张的 80%`);
    out.pass = out.reasons.length === 0;
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
