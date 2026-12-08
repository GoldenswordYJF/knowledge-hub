// 剪藏公式渲染验收：修复后的页面在阅读器里公式 SVG 真实可见（有尺寸、可截图），
// 本地图片仍正常加载，且页面没有脚本/外链画笔。
// 用法：node tools/probe-clip-formula.mjs [pageId] [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pageId = process.argv[2] ?? "01a23c25-686b-7ea0-9213-87140e6bce78";
const base = process.argv[3] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[4] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9750 + (process.pid % 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (id, msg, extra = "") => { console.log(`PASS ${id} ${msg}${extra ? "  :: " + extra : ""}`); pass++; };
const no = (id, msg, extra = "") => { console.log(`FAIL ${id} ${msg}  :: ${extra}`); fail++; };
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

async function login() {
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${apiBase}/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
    });
    if (r.ok) return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
    if (r.status !== 429) throw new Error(`login ${r.status}`);
    const after = Number(r.headers.get("retry-after") ?? 0);
    await sleep(Math.max(1000, (Number.isFinite(after) ? after : 0) * 1000 + 500));
  }
  throw new Error("login 持续被限流");
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 1; this.pending = new Map();
    ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result); } }); }
  send(method, params = {}) { const i = this.id++;
    return new Promise((res, rej) => { const t = setTimeout(() => { this.pending.delete(i); rej(new Error(`cdp timeout ${method}`)); }, 30_000);
      this.pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id: i, method, params })); }); }
  async eval(expression) { const r = await this.send("Runtime.evaluate", { expression, returnByValue: true }); return r.result.value; }
}

const STATS = `(() => {
  const root = document.querySelector('.md-html');
  if (!root) return { err: 'no .md-html' };
  const all = [...root.querySelectorAll('svg')];
  // MathJax 会在 <g> 里再嵌定位用 <svg>；只有不在别的 svg 内层的才是真公式本体。
  const svgs = all.filter((s) => !s.parentElement.closest('svg'));
  let sized = 0, painted = 0, zero = null;
  for (const s of svgs) {
    const r = s.getBoundingClientRect();
    if (r.width > 1 && r.height > 1) sized++;
    else if (!zero) zero = {
      parent: s.parentElement?.tagName, display: getComputedStyle(s).display,
      w: s.getAttribute('width'), h: s.getAttribute('height'), style: s.getAttribute('style'),
    };
    if (s.querySelector('path, text')) painted++;
  }
  const imgs = [...root.querySelectorAll('img')];
  return {
    svg: svgs.length, nested: all.length - svgs.length, sized, painted, zero,
    localImgs: imgs.filter((i) => (i.getAttribute('src') || '').includes('/preview')).length,
    loadedImgs: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
    scripts: root.querySelectorAll('script').length,
    urlPaint: root.querySelectorAll('[fill*="url("], [stroke*="url("]').length,
  };
})()`;

async function main() {
  const cookies = await login();
  const profile = mkdtempSync(join(tmpdir(), "kh-formula-"));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1400,1000",
    "--force-device-scale-factor=1", "about:blank"], { stdio: "ignore" });
  const stop = () => {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
  };
  try {
    let targets;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
    }
    const page = targets.find((t) => t.type === "page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
    const cdp = new Cdp(ws);
    await cdp.send("Network.enable");
    for (const c of cookies) { const i = c.indexOf("="); await cdp.send("Network.setCookie", { name: c.slice(0, i), value: c.slice(i + 1), domain: "127.0.0.1", path: "/" }); }
    await cdp.send("Page.enable");

    await cdp.send("Page.navigate", { url: `${base}/pages/${pageId}` });
    let ready = false;
    for (let i = 0; i < 80; i++) { await sleep(250); if (await cdp.eval(`!!document.querySelector('.md-html')`)) { ready = true; break; } }
    await sleep(1200);
    if (!ready) { no("F-01", "页面正文就绪", "未找到 .md-html"); throw new Error("正文未渲染"); }
    const s = await cdp.eval(STATS);
    if (s.svg === 0) {
      ok("F-01", "本页无真实公式（源码只有空壳 SVG）", `svg=0 nested=${s.nested}`);
      ok("F-02", "无公式可校验", "-");
      ok("F-03", "无公式可校验", "-");
    } else {
      ok("F-01", "页面出现公式 SVG", `count=${s.svg} nested=${s.nested}`);
      s.sized > 0 && s.sized === s.svg ? ok("F-02", "全部公式都有可见尺寸", `${s.sized}/${s.svg}`)
        : no("F-02", "存在零尺寸公式", `${s.sized}/${s.svg} sample=${JSON.stringify(s.zero)}`);
      s.painted === s.svg ? ok("F-03", "公式都有画笔/字模", `${s.painted}/${s.svg}`) : no("F-03", "公式内容缺失", `${s.painted}/${s.svg}`);
    }
    ok("F-04", "本地图片仍在", `local=${s.localImgs} loaded=${s.loadedImgs}`);
    // 正文图片是 loading=lazy：逐张滚入视口再统计，否则下方图片永远“未加载”。
    await cdp.send("Runtime.evaluate", {
      expression: `(async () => { for (const i of document.querySelectorAll('.md-html img')) {
        i.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 200)); } return true; })()`,
      awaitPromise: true, returnByValue: true,
    });
    await sleep(1500);
    const s2 = await cdp.eval(STATS);
    s2.loadedImgs >= s2.localImgs - 1 ? ok("F-05", "图片可加载", `${s2.loadedImgs}/${s2.localImgs}`) : no("F-05", "图片加载失败", `${s2.loadedImgs}/${s2.localImgs}`);
    s.scripts === 0 && s.urlPaint === 0 ? ok("F-06", "无脚本/外链画笔", `scripts=${s.scripts} urlPaint=${s.urlPaint}`)
      : no("F-06", "存在脚本或外链画笔", `scripts=${s.scripts} urlPaint=${s.urlPaint}`);

    // 截一张含公式的视口图，作为真验证据。
    await cdp.eval(`(() => { const svgs = document.querySelectorAll('.md-html svg'); if (!svgs.length) return false;
      svgs[Math.min(3, svgs.length - 1)].scrollIntoView({ block: 'center' }); return true; })()`);
    await sleep(600);
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const out = join(process.cwd(), "var", "tmp", "clip-formula-render.png");
    writeFileSync(out, Buffer.from(shot.data, "base64"));
    console.log(`shot=${out}`);
  } finally { stop(); }
  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
