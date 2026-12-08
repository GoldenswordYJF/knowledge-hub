// 剪藏深色模式可读性验收：白纸内部一律浅色语义，任何正文元素不许出现「深底深字」。
// 判据：非 pre 的带字元素，文字色对实际背景色的 WCAG 对比度 >= 3:1；表格表头/斑马纹底必须是浅色。
// Windows 侧运行：node tools/probe-clip-contrast.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9700 + (process.pid % 300);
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

async function api(path, cookie) {
  const r = await fetch(`${apiBase}${path}`, { headers: { cookie } });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 1; this.pending = new Map();
    ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result); } }); }
  send(method, params = {}) { const i = this.id++;
    return new Promise((res, rej) => { const t = setTimeout(() => { this.pending.delete(i); rej(new Error(`cdp timeout ${method}`)); }, 20_000);
      this.pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id: i, method, params })); }); }
  async eval(expression) { const r = await this.send("Runtime.evaluate", { expression, returnByValue: true }); return r.result.value; }
}

/** 找一篇带表格的剪藏页：表头/斑马纹正是深色主题下最容易漏颜色的地方；可传 pageId 指定夹具。 */
async function pickClip(cookie, forced) {
  if (forced) {
    const d = await api(`/pages/${forced}`, cookie);
    return { id: forced, title: d.title ?? forced };
  }
  const spaces = await api("/spaces", cookie);
  let checked = 0;
  for (const s of spaces) {
    const pages = (await api(`/spaces/${s.id}/pages?flat=1&limit=200`, cookie)).items;
    for (const p of pages) {
      if (p.type !== "webclip") continue;
      if (++checked > 25) break;
      const d = await api(`/pages/${p.id}`, cookie).catch(() => null);
      const html = typeof d?.content?.html === "string" ? d.content.html : "";
      if (html.includes("<table") && html.includes("<th")) return { id: p.id, title: p.title };
    }
  }
  throw new Error("语料里没有带表格的剪藏页");
}

const SCAN = `(() => {
  const root = document.querySelector('.md-html');
  if (!root) return { err: 'no .md-html' };
  const parse = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s); if (!m) return null;
    const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const bgOf = (el) => { let e = el; while (e && e !== root.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0.5) return c; e = e.parentElement; }
    return { r: 255, g: 255, b: 255, a: 1 }; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
  const seen = new Set();
  const bad = []; let scanned = 0, min = 99, lightText = 0, lightTextBad = 0;
  for (const el of root.querySelectorAll('*')) {
    if (!ownText(el) || seen.has(el)) continue;
    scanned++;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || el.getBoundingClientRect().width === 0) continue;
    // 代码块自带的语法注释本来就是压暗的，属于原文设计，不在本轮判据里。
    if (el.closest('pre')) continue;
    const fg = parse(cs.color); if (!fg) continue;
    const bg = bgOf(el);
    const r = ratio(fg, bg);
    if (lum(fg) >= 0.6) { lightText++; if (lum(bg) >= 0.6) lightTextBad++; }
    if (r < min) min = r;
    if (r < 3) bad.push({ tag: el.tagName.toLowerCase(), color: cs.color,
      bg: 'rgb(' + bg.r + ',' + bg.g + ',' + bg.b + ')',
      ratio: +r.toFixed(2), text: (el.textContent || '').trim().slice(0, 24) });
  }
  return { scanned, min: +min.toFixed(2), bad: bad.sort((a, b) => a.ratio - b.ratio).slice(0, 8),
    totalBad: bad.length, lightText, lightTextBad };
})()`;

async function main() {
  const cookies = await login();
  const cookie = cookies.join("; ");
  const clip = await pickClip(cookie, process.argv[4]);
  console.log(`夹具「${String(clip.title).slice(0, 30)}」`);

  const profile = mkdtempSync(join(tmpdir(), "kh-contrast-"));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1912,1100",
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

    await cdp.send("Page.navigate", { url: `${base}/pages/${clip.id}` });
    let ready = false;
    for (let i = 0; i < 60; i++) { await sleep(250); if (await cdp.eval(`!!document.querySelector('.md-html table th')`)) { ready = true; break; } }
    await sleep(500);
    const theme = await cdp.eval(`document.documentElement.getAttribute('data-theme') || document.body.getAttribute('data-theme') || 'unknown'`);
    if (!ready) { no("C-01", "剪藏白纸与表格就绪", `theme=${theme}`); throw new Error("表格未渲染"); }
    ok("C-01", "剪藏白纸与表格就绪", `theme=${theme}`);

    const s = await cdp.eval(SCAN);
    if (s.err) { no("C-02", "对比度扫描", s.err); throw new Error(s.err); }
    s.min >= 3 && s.totalBad === 0
      ? ok("C-02", "正文元素对比度全部 >= 3:1（非代码块）", `scanned=${s.scanned} min=${s.min}`)
      : no("C-02", "存在深底深字/浅底浅字", `scanned=${s.scanned} min=${s.min} bad=${JSON.stringify(s.bad)}`);
    s.lightTextBad === 0
      ? ok("C-03", "浅色字全部补齐了深底（白字不再落在白纸上）", `浅字元素=${s.lightText} 未补=${s.lightTextBad}`)
      : no("C-03", "仍有浅色字落在浅底上", `浅字元素=${s.lightText} 未补=${s.lightTextBad}`);
  } finally { stop(); }
  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
