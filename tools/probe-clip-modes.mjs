// 剪藏明暗双模式复检：同一篇剪藏分别在浅色/深色主题下量对比度与居中，任何正文/代码块/页头看不清、
// 图片或表格没居中都算失败。与 probe-clip-contrast 的区别：本探针对 6 篇不同版式的剪藏各跑两种模式，
// 且把 rgba 文字色按「叠加到实际背景后的颜色」计算（直接量 rgb 会把半透明深灰当成纯黑，漏掉看不清的字）。
// Windows 侧运行：node tools/probe-clip-modes.mjs [baseUrl] [apiBase] [pageId...]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const forced = process.argv.slice(4);
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9800 + (process.pid % 150);
const SHOT_DIR = "var/preview-shots/clip-modes";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (id, msg, extra = "") => { console.log(`PASS ${id} ${msg}${extra ? "  :: " + extra : ""}`); pass++; };
const no = (id, msg, extra = "") => { console.log(`FAIL ${id} ${msg}  :: ${extra}`); fail++; };
setTimeout(() => { console.error("watchdog 360s"); process.exit(2); }, 360_000).unref();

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

/** 挑 6 篇版式互不相同的剪藏：表格、内联徽标底色、图片墙、重底色+rgba、代码块、rgba 文字。 */
async function pickClips(cookie) {
  const spaces = await api("/spaces", cookie);
  const all = [];
  for (const s of spaces) {
    const pages = (await api(`/spaces/${s.id}/pages?flat=1&limit=200`, cookie)).items;
    for (const p of pages) if (p.type === "webclip") all.push(p);
  }
  const feats = [];
  for (const p of all) {
    const d = await api(`/pages/${p.id}`, cookie).catch(() => null);
    const h = typeof d?.content?.html === "string" ? d.content.html : "";
    const n = (re) => (h.match(re) ?? []).length;
    feats.push({
      id: p.id, title: p.title, len: h.length,
      table: n(/<table/g), th: n(/<th/g), pre: n(/<pre/g), img: n(/<img/g),
      bg: n(/background-color/gi), rgba: n(/rgba\(/g),
    });
  }
  const buckets = [
    ["表格", (f) => f.table >= 2 && f.th >= 8],
    ["徽标底色", (f) => f.bg >= 10 && f.bg <= 40 && f.table >= 1],
    ["图片墙", (f) => f.img >= 30],
    ["重底色+rgba", (f) => f.bg >= 50],
    ["代码块", (f) => f.pre >= 10],
    ["rgba 文字", (f) => f.rgba >= 20 && f.img >= 4],
  ];
  const chosen = [];
  for (const [label, pred] of buckets) {
    const hit = feats.find((f) => pred(f) && !chosen.some((c) => c.id === f.id));
    if (hit) chosen.push({ ...hit, label });
  }
  for (const f of feats) { if (chosen.length >= 6) break; if (!chosen.some((c) => c.id === f.id)) chosen.push({ ...f, label: "补充" }); }
  return chosen;
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 1; this.pending = new Map();
    ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result); } }); }
  send(method, params = {}) { const i = this.id++;
    return new Promise((res, rej) => { const t = setTimeout(() => { this.pending.delete(i); rej(new Error(`cdp timeout ${method}`)); }, 25_000);
      this.pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id: i, method, params })); }); }
  async eval(expression) { const r = await this.send("Runtime.evaluate", { expression, returnByValue: true }); return r.result.value; }
}

/** 页面内扫描：正文（.md-html，跳过 pre）+ 页头（.reader-head）。fg 的 rgba 与祖先底色逐层合成后算对比度。 */
function scan() {
  const parse = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(s); if (!m) return null;
    const p = m[1].split(",").map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 };
  };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const over = (top, bottom) => ({ r: top.a * top.r + (1 - top.a) * bottom.r,
    g: top.a * top.g + (1 - top.a) * bottom.g, b: top.a * top.b + (1 - top.a) * bottom.b, a: 1 });
  // 从元素往上逐层叠底色，一直叠到停靠点（正文停到 .md-html 之外，页头停到 body）。
  const bgOf = (el, stopAt) => {
    const layers = [];
    for (let e = el; e && e !== stopAt; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0) layers.push(c);
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc);
    return acc;
  };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && !!n.textContent.trim());

  const collect = (scope, stopAt, skipPre) => {
    const bad = []; let scanned = 0, min = 99, lightText = 0, lightTextBad = 0, translucent = 0;
    for (const el of scope.querySelectorAll("*")) {
      if (!ownText(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || el.getBoundingClientRect().width === 0) continue;
      if (skipPre && el.closest("pre")) continue;
      scanned++;
      const fg = parse(cs.color); if (!fg) continue;
      const bg = bgOf(el, stopAt);
      const fgv = fg.a < 0.999 ? over(fg, bg) : fg;
      if (fg.a < 0.999) translucent++;
      const r = ratio(fgv, bg);
      if (lum(fgv) >= 0.6) { lightText++; if (lum(bg) >= 0.6) lightTextBad++; }
      if (r < min) min = r;
      if (r < 3) bad.push({ tag: el.tagName.toLowerCase(), color: cs.color,
        bg: "rgb(" + Math.round(bg.r) + "," + Math.round(bg.g) + "," + Math.round(bg.b) + ")",
        ratio: +r.toFixed(2), text: (el.textContent || "").trim().slice(0, 20) });
    }
    return { scanned, min: +min.toFixed(2), totalBad: bad.length,
      bad: bad.sort((a, b) => a.ratio - b.ratio).slice(0, 6),
      lightText, lightTextBad, translucent };
  };

  const root = document.querySelector(".md-html");
  if (!root) return { err: "no .md-html" };
  const paper = parse(getComputedStyle(root).backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 };
  const body = collect(root, root.parentElement, false);
  const head = document.querySelector(".reader-head");
  const chrome = head ? collect(head, document.body, false) : { scanned: 0, min: 99, totalBad: 0, bad: [], lightText: 0, lightTextBad: 0, translucent: 0 };
  const filled = root.querySelectorAll('[style*="background-color: rgb(35, 38, 46)"]').length;

  // 居中判据：相对白纸内容盒左右留白相等（±12 px）；比内容盒还宽（横向滚动）的表格不算偏离。
  const rr = root.getBoundingClientRect();
  const cs = getComputedStyle(root);
  const cl = rr.left + parseFloat(cs.paddingLeft);
  const cr = rr.right - parseFloat(cs.paddingRight);
  const media = { checked: 0, offMax: 0, bad: [] };
  const chk = (el, kind, minW) => {
    const r = el.getBoundingClientRect();
    if (r.width < minW || r.width === 0 || r.width > cr - cl + 1) return;
    media.checked++;
    const off = Math.abs((r.left - cl) - (cr - r.right));
    if (off > media.offMax) media.offMax = +off.toFixed(1);
    if (off > 12) media.bad.push({ kind, off: +off.toFixed(1), w: Math.round(r.width) });
  };
  for (const img of root.querySelectorAll("img")) chk(img, "img", 240);
  for (const t of root.querySelectorAll("table")) chk(t, "table", 160);

  return { paperLum: +lum(paper).toFixed(2), paperAlpha: paper.a, filled, body, chrome, media,
    theme: document.documentElement.getAttribute("data-theme") || "unknown" };
}

async function main() {
  const cookies = await login();
  const cookie = cookies.join("; ");
  const clips = forced.length
    ? await Promise.all(forced.map(async (id) => ({ id, title: (await api(`/pages/${id}`, cookie)).title, label: "指定" })))
    : await pickClips(cookie);
  console.log("夹具：" + clips.map((c) => `${c.label}「${String(c.title).slice(0, 14)}」`).join("；"));

  const profile = mkdtempSync(join(tmpdir(), "kh-modes-"));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1912,1100",
    "--force-device-scale-factor=1", "about:blank"], { stdio: "ignore" });
  const stop = () => {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
  };
  const SCAN = "(" + scan.toString() + ")()";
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1912, height: 1100, deviceScaleFactor: 1, mobile: false });
    mkdirSync(SHOT_DIR, { recursive: true });

    for (const clip of clips) {
      for (const mode of ["light", "dark"]) {
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: mode }] });
        await cdp.send("Page.navigate", { url: `${base}/pages/${clip.id}` });
        let ready = false;
        for (let i = 0; i < 80; i++) { await sleep(250); if (await cdp.eval(`document.querySelectorAll('.md-html img, .md-html table, .md-html pre').length > 0 || (!!document.querySelector('.md-html') && document.readyState === 'complete')`)) { ready = await cdp.eval(`!!document.querySelector('.md-html')`); if (ready) break; } }
        await sleep(1200);
        const s = await cdp.eval(SCAN);
        const tag = `${mode === "light" ? "L" : "D"}·${String(clip.title).slice(0, 12)}`;
        if (s.err) { no(tag + "-01", "剪藏白纸就绪", s.err); continue; }
        s.theme === mode
          ? ok(tag + "-01", "主题已切换", `theme=${s.theme} 白纸亮度=${s.paperLum} 补底色=${s.filled}`)
          : no(tag + "-01", "主题未切换", `theme=${s.theme} 期望=${mode}`);
        s.paperLum >= 0.85 && s.paperAlpha > 0.99
          ? ok(tag + "-02", "白纸仍是浅色底板", `lum=${s.paperLum}`)
          : no(tag + "-02", "白纸底板异常", `lum=${s.paperLum} alpha=${s.paperAlpha}`);
        s.body.totalBad === 0
          ? ok(tag + "-03", "正文与代码块文字对比度 >= 3:1", `scanned=${s.body.scanned} min=${s.body.min} 半透明=${s.body.translucent}`)
          : no(tag + "-03", "正文/代码块存在看不清的配对", `scanned=${s.body.scanned} min=${s.body.min} bad=${JSON.stringify(s.body.bad)}`);
        s.body.lightTextBad === 0
          ? ok(tag + "-04", "浅色字都落在深底上", `浅字=${s.body.lightText}`)
          : no(tag + "-04", "浅色字落在浅底", `浅字=${s.body.lightText} 未补=${s.body.lightTextBad}`);
        s.chrome.totalBad === 0
          ? ok(tag + "-05", "页头标题/元信息对比度 >= 3:1", `scanned=${s.chrome.scanned} min=${s.chrome.min}`)
          : no(tag + "-05", "页头存在看不清的配对", `min=${s.chrome.min} bad=${JSON.stringify(s.chrome.bad)}`);
        s.media.bad.length === 0
          ? ok(tag + "-06", "图片与表格在正文栏内居中", `检查=${s.media.checked} 最大偏移=${s.media.offMax}px`)
          : no(tag + "-06", "图片或表格未居中", `检查=${s.media.checked} bad=${JSON.stringify(s.media.bad.slice(0, 6))}`);
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(join(SHOT_DIR, `${clip.id.slice(0, 8)}-${mode}.png`), Buffer.from(shot.data, "base64"));
      }
    }
  } finally { stop(); }
  console.log(`\nPASS=${pass} FAIL=${fail}  截图 ${SHOT_DIR}/`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
