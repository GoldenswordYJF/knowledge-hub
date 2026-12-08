// 阅读栏宽度验收：所有页型（md/纯文本/表格/docx/pptx/音频/pdf/图片/剪藏）共用同一个上限 --reader-max=1400，
// 窄窗随 wb-main 收缩，任何一档都不许横向溢出。图片另加一条：宽度铺满舞台、不再被 70vh 高度上限压窄。
// 以后新增预览类型不用再改这里，只要落在 .reader 里就自动继承。
// Windows 侧运行：node tools/probe-reader-width.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9400 + (process.pid % 300);
const CAP = 1400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (id, msg, extra = "") => { console.log(`PASS ${id} ${msg}${extra ? "  :: " + extra : ""}`); pass++; };
const no = (id, msg, extra = "") => { console.log(`FAIL ${id} ${msg}  :: ${extra}`); fail++; };
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

async function login() {
  const r = await fetch(`${apiBase}/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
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

// sel：该页型真正决定"空间有没有用满"的内容元素（音频是播放器、docx 是正文容器、pdf 是 iframe）。
const KINDS = [
  { key: "md", re: /\.md$/i, sel: ".reader-body .md p" },
  { key: "text", re: /\.(txt|csv)$/i, sel: ".reader-body .csv-scroll, .reader-body .md p" },
  { key: "docx", re: /\.docx$/i, sel: ".reader-body .docx-preview" },
  { key: "pptx", re: /\.pptx$/i, sel: ".reader-body .pptx-slides" },
  { key: "audio", re: /\.(wav|mp3|m4a|flac|ogg)$/i, sel: ".reader-body .reader-audio" },
  { key: "pdf", re: /\.pdf$/i, sel: ".reader-body .reader-pdf" },
  { key: "image", re: /\.(png|jpe?g|webp|gif)$/i, sel: ".reader-body .reader-image" },
];

async function measure(cdp, url, W, H) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url });
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const ready = await cdp.eval(`!!document.querySelector('.reader .reader-body')`);
    if (ready) break;
  }
  await sleep(900);
  return cdp.eval(`(() => {
    const w = (sel) => { const e = document.querySelector(sel); return e ? Math.round(e.getBoundingClientRect().width) : null; };
    const mainEl = document.querySelector('.wb-main');
    const clip = !!document.querySelector('.reader-clip');
    const stage = document.querySelector('.image-stage');
    return {
      vw: window.innerWidth, main: mainEl ? mainEl.clientWidth : null,
      reader: w('.reader'), body: w('.reader-body'),
      inner: w(${JSON.stringify(KINDS.map((k) => k.sel).join(", "))}),
      clipInner: w('.reader-body .md-html'),
      stage: stage ? stage.clientWidth : null,
      clip, overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`);
}

function same(a, b, tol = 1) { return a != null && b != null && Math.abs(a - b) <= tol; }

async function main() {
  const cookie = (await login()).join("; ");
  const spaces = await api("/spaces", cookie);
  const spaceId = spaces[0].id;
  const pages = (await api(`/spaces/${spaceId}/pages?flat=1&limit=500`, cookie)).items;
  const fixtures = {};
  for (const k of KINDS) fixtures[k.key] = pages.find((p) => k.re.test(p.title));
  const clip = pages.find((p) => p.type === "webclip");
  if (!fixtures.md || !clip) throw new Error(`语料缺夹具：md=${!!fixtures.md} clip=${!!clip}`);
  const picked = Object.entries(fixtures).filter(([, p]) => p).map(([k, p]) => `${k}=${p.title.slice(0, 24)}`).join(" ");

  const profile = mkdtempSync(join(tmpdir(), "kh-width-"));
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
    for (const c of (await login())) { const i = c.indexOf("="); await cdp.send("Network.setCookie", { name: c.slice(0, i), value: c.slice(i + 1), domain: "127.0.0.1", path: "/" }); }
    await cdp.send("Page.enable");

    console.log(`夹具 ${picked}`);

    const wide = await measure(cdp, `${base}/pages/${fixtures.md.id}`, 1912, 1100);
    const cap = Math.min(CAP, wide.main);
    wide.reader === cap ? ok("W-01", "md 正文栏跟随唯一上限 min(--reader-max, main)") : no("W-01", "md 正文栏未跟随", `main=${wide.main} reader=${wide.reader} 期望=${cap}`);
    wide.inner >= 820 ? ok("W-02", "md 正文行宽达标", `prose=${wide.inner}`) : no("W-02", "md 正文行宽不足", `prose=${wide.inner}`);
    !wide.overflowX ? ok("W-03", "宽窗无横向溢出", `vw=${wide.vw}`) : no("W-03", "宽窗出现横向溢出", `vw=${wide.vw}`);

    const narrow = await measure(cdp, `${base}/pages/${fixtures.md.id}`, 1440, 1000);
    narrow.reader === narrow.main ? ok("W-04", "窄窗正文栏让位给 main（不溢出）", `main=${narrow.main} reader=${narrow.reader}`) : no("W-04", "窄窗正文栏与 main 不符", `main=${narrow.main} reader=${narrow.reader}`);
    !narrow.overflowX ? ok("W-05", "窄窗无横向溢出", `vw=${narrow.vw}`) : no("W-05", "窄窗出现横向溢出", `vw=${narrow.vw}`);

    // 文档类页型：正文栏一致跟随上限 + 内容真的铺满 .reader-body 的内容盒，且不许横向溢出。
    // pad = 该页型在 body 里被刻意保留的内边距（文字类 40×2、音频另有 stage 16×2、舞台类 0）。
    for (const [key, id, pad] of [["text", "W-06", 80], ["docx", "W-07", 80], ["pptx", "W-08", 80], ["audio", "W-09", 112], ["pdf", "W-10", 0]]) {
      const fx = fixtures[key];
      if (!fx) { ok(id, `${key} 页宽度口径一致（无此类页，跳过）`); continue; }
      const m = await measure(cdp, `${base}/pages/${fx.id}`, 1912, 1100);
      const want = Math.min(CAP, m.main);
      const filled = pad == null ? true : same(m.inner, m.body - 2 - pad, 2);
      m.reader === want && filled && !m.overflowX
        ? ok(id, `${key} 页 reader=min(${CAP}, main) 且内容铺满 body`, `main=${m.main} reader=${m.reader} body=${m.body} inner=${m.inner}`)
        : no(id, `${key} 页宽度口径不符`, `main=${m.main} reader=${m.reader} 期望=${want} body=${m.body} inner=${m.inner} 应≈${m.body - 2 - (pad ?? 0)} overflowX=${m.overflowX}`);
    }

    const img = fixtures.image;
    if (!img) ok("W-11", "图片按宽度铺满舞台（无此类页，跳过）");
    else {
      const m = await measure(cdp, `${base}/pages/${img.id}`, 1912, 1100);
      const want = Math.min(CAP, m.main);
      // 高图会让舞台出现纵向滚动条，stage 的 clientWidth 比 body 少 15 px；只比「图片是否等于舞台可用宽」。
      same(m.inner, m.stage, 1) && m.stage <= m.body - 1 && m.stage >= m.body - 20 && m.reader === want && !m.overflowX
        ? ok("W-11", "图片按宽度铺满舞台，不再被高度上限压窄", `img=${m.inner} stage=${m.stage} body=${m.body}`)
        : no("W-11", "图片未铺满舞台", `img=${m.inner} stage=${m.stage} body=${m.body} reader=${m.reader}/${want} overflowX=${m.overflowX}`);
    }

    const c = await measure(cdp, `${base}/pages/${clip.id}`, 1912, 1100);
    const cWant = Math.min(CAP, c.main);
    // 剪藏白纸铺满预览区：md-html 宽度 == reader-body 内容盒（只余 1 px 边框），不再留 md 的 40 px 暗边距。
    c.clip && c.reader === cWant && same(c.clipInner, c.body - 2, 2) && !c.overflowX
      ? ok("W-12", "剪藏白纸铺满预览区（body 内容盒）", `reader=${c.reader} md-html=${c.clipInner} body=${c.body}`)
      : no("W-12", "剪藏白纸未铺满预览区", `clip=${c.clip} main=${c.main} reader=${c.reader} 期望=${cWant} md-html=${c.clipInner} 应≈${c.body - 2} overflowX=${c.overflowX}`);
  } finally { stop(); }
  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
