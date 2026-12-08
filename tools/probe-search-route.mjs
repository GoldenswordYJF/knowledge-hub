// 搜索结果路由验收：/search?q= 承载搜索态，点结果进文档预览、浏览器后退回到同一批结果，刷新也不丢。
// Windows 侧运行：node tools/probe-search-route.mjs [baseUrl] [apiBase]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9800 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (id, msg, extra = "") => { console.log(`PASS ${id} ${msg}${extra ? "  :: " + extra : ""}`); pass++; };
const no = (id, msg, extra = "") => { console.log(`FAIL ${id} ${msg}  :: ${extra}`); fail++; };
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

async function login() {
  // 登录限流 5 次/60 s；连跑多个探针时照 Retry-After 退避，别把 429 误判成登录失败。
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
  async waitFor(expr, tries = 60) {
    for (let i = 0; i < tries; i++) { await sleep(250); if (await this.eval(`!!(${expr})`)) return true; }
    return false;
  }
}

/** 用真实命中的查询词：从现有页面标题里取一段，先用 API 确认能出结果；取两个不同的词。 */
async function pickQueries(cookie) {
  const found = [];
  const spaces = await api("/spaces", cookie);
  for (const s of spaces) {
    const pages = (await api(`/spaces/${s.id}/pages?flat=1&limit=200`, cookie)).items;
    for (const p of pages) {
      const t = String(p.title ?? "").trim();
      if (t.length < 4) continue;
      const q = t.slice(0, 4);
      if (found.some((f) => f.q === q)) continue;
      const r = await api(`/search?q=${encodeURIComponent(q)}&limit=20`, cookie);
      if (Array.isArray(r.items) && r.items.length > 0) found.push({ q, expect: r.items.length, firstTitle: r.items[0].title });
      if (found.length >= 2) return found;
    }
  }
  if (found.length < 1) throw new Error("找不到能出结果的查询词");
  return found;
}

async function main() {
  const cookies = await login();
  const cookie = cookies.join("; ");
  const [firstQ, secondQ] = await pickQueries(cookie);
  const { q, expect, firstTitle } = firstQ;
  const alt = secondQ ?? firstQ;
  const qUrl = `${base}/search?q=${encodeURIComponent(q)}`;
  console.log(`查询词「${q}」期望 ${expect} 条，首条「${String(firstTitle).slice(0, 24)}」`);

  const profile = mkdtempSync(join(tmpdir(), "kh-search-"));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1600,1000",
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

    // S-01 深链直达 /search?q=：SPA 路由不吃 404，直接渲染结果列表
    await cdp.send("Page.navigate", { url: qUrl });
    const listReady = await cdp.waitFor(`document.querySelectorAll('.result-card').length > 0`);
    const s1 = await cdp.eval(`(() => ({
      url: location.pathname + location.search,
      cards: document.querySelectorAll('.result-card').length,
      heading: document.querySelector('.dash h1')?.textContent ?? null,
      hint: document.querySelector('.dash .hint')?.textContent ?? null,
    }))()`);
    listReady && s1.cards === expect && s1.heading === "搜索结果" && (s1.hint ?? "").includes(`${expect} 条`) && s1.url === `/search?q=${encodeURIComponent(q)}`
      ? ok("S-01", "深链 /search?q= 直达结果列表", `cards=${s1.cards} hint=${s1.hint}`)
      : no("S-01", "深链结果列表不符", JSON.stringify(s1));

    // S-02 刷新不丢：状态来自 URL，而不是内存
    await cdp.send("Page.reload", { ignoreCache: false });
    const reloadOk = await cdp.waitFor(`document.querySelectorAll('.result-card').length > 0`);
    const s2 = await cdp.eval(`document.querySelectorAll('.result-card').length`);
    reloadOk && s2 === expect ? ok("S-02", "刷新后结果列表原样恢复", `cards=${s2}`)
      : no("S-02", "刷新后结果丢失", `cards=${s2} 期望=${expect}`);

    // S-03 点第一条 → 进文档预览页，结果列表让位
    const clicked = await cdp.eval(`(() => {
      const el = document.querySelector('.result-card');
      const title = el.querySelector('.result-title')?.firstChild?.textContent?.trim() ?? '';
      el.click();
      return title;
    })()`);
    const docReady = await cdp.waitFor(`!!document.querySelector('.reader .reader-body')`);
    const s3 = await cdp.eval(`(() => ({
      url: location.pathname,
      cards: document.querySelectorAll('.result-card').length,
      h1: document.querySelector('.reader-head h1')?.textContent?.trim() ?? null,
    }))()`);
    docReady && /^\/pages\/[^/]+$/.test(s3.url) && s3.cards === 0 && s3.h1 === clicked
      ? ok("S-03", "点结果进文档预览，搜索结果让位", `${s3.url} h1=${s3.h1}`)
      : no("S-03", "点结果未进文档", `clicked=${clicked} ${JSON.stringify(s3)}`);

    // S-04 浏览器后退 → 回到同一批结果（同一个 q、同一条数）
    await cdp.eval(`history.back()`);
    const backOk = await cdp.waitFor(`document.querySelectorAll('.result-card').length > 0`);
    const s4 = await cdp.eval(`(() => ({
      url: location.pathname + location.search,
      cards: document.querySelectorAll('.result-card').length,
      first: document.querySelector('.result-card .result-title')?.firstChild?.textContent?.trim() ?? null,
    }))()`);
    backOk && s4.url === `/search?q=${encodeURIComponent(q)}` && s4.cards === expect && s4.first === s3.h1
      ? ok("S-04", "后退回到同一批搜索结果", `${s4.url} cards=${s4.cards}`)
      : no("S-04", "后退未回到搜索结果", JSON.stringify(s4));

    // S-05 再点结果、再后退一次：前进/后退历史里文档与结果可反复切换
    await cdp.eval(`document.querySelector('.result-card').click()`);
    const again = await cdp.waitFor(`!!document.querySelector('.reader .reader-body')`);
    await cdp.eval(`history.back()`);
    const back2 = await cdp.waitFor(`document.querySelectorAll('.result-card').length > 0`);
    const s5 = await cdp.eval(`document.querySelectorAll('.result-card').length`);
    again && back2 && s5 === expect ? ok("S-05", "二次进入/后退依然互不污染", `cards=${s5}`)
      : no("S-05", "二次往返异常", `again=${again} back=${back2} cards=${s5}`);

    // S-06 顶栏输入换查询：URL 换成新的 q，结果按新词重放
    await cdp.eval(`(() => {
      const input = document.querySelector('.search-bar input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(alt.q)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(200);
    await cdp.eval(`document.querySelector('.search-bar .btn-primary').click()`);
    const swapped = await cdp.waitFor(`document.querySelectorAll('.result-card').length === ${alt.expect}`);
    const s6 = await cdp.eval(`(() => ({
      url: location.pathname + location.search,
      value: document.querySelector('.search-bar input')?.value ?? null,
      cards: document.querySelectorAll('.result-card').length,
      hint: document.querySelector('.dash .hint')?.textContent ?? null,
    }))()`);
    swapped && alt.q !== q && s6.url === `/search?q=${encodeURIComponent(alt.q)}` && s6.value === alt.q && s6.cards === alt.expect
      ? ok("S-06", "顶栏换词走路由 /search?q=（新词新历史）", `「${alt.q}」cards=${s6.cards}`)
      : no("S-06", "换词重查异常", JSON.stringify(s6));

    // S-07 清除：回到首页，输入框清空
    await cdp.eval(`[...document.querySelectorAll('.search-bar button')].find((b) => b.textContent.trim() === '清除')?.click()`);
    await sleep(1000);
    const s7 = await cdp.eval(`(() => ({
      url: location.pathname + location.search,
      value: document.querySelector('.search-bar input')?.value ?? null,
      cards: document.querySelectorAll('.result-card').length,
    }))()`);
    s7.url === "/" && s7.value === "" && s7.cards === 0
      ? ok("S-07", "清除回到首页且不残留结果", `cards=${s7.cards}`)
      : no("S-07", "清除行为异常", JSON.stringify(s7));
  } finally { stop(); }
  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
