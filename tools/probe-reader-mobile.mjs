// 移动端阅读页空间利用率探针：393px 视口下剪藏/笔记正文列宽度下限、
// 桌面 1400px 视口下三层内边距不得被改动。0=PASS。
// 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-reader-mobile.sh [pageId]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const pageId = process.argv[3] ?? "01a207dd-6f7d-7cae-acc5-b453929b2022";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 10970 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 登录限流是 5 次/60 s（apps/api/src/common/guards/login-rate-limit.guard.ts）：连跑多个探针时第 6 次会 429，
// 曾经表现为「正文没渲染」的假失败。照 Retry-After 等待重试，而不是把 429 当页面问题。
async function loginRetry() {
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${base}/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
    });
    if (r.ok) return r;
    if (r.status !== 429) throw new Error(`login ${r.status}`);
    const after = Number(r.headers.get("retry-after") ?? 0);
    await sleep(Math.max(1000, (Number.isFinite(after) ? after : 0) * 1000 + 500));
  }
  throw new Error("login 持续被限流");
}
const login = await loginRetry();
const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => {
  const p = c.split(";")[0];
  const i = p.indexOf("=");
  return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
});
const profile = mkdtempSync(join(tmpdir(), "kh-rmob-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
const measure = `(() => {
  const el = document.querySelector('.md-html') || document.querySelector('.reader-body .md');
  if (!el) return { err: 'no content el' };
  const b = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return { w: Math.round(b.width), padL: parseInt(cs.paddingLeft), padR: parseInt(cs.paddingRight), vw: innerWidth };
})()`;
try {
  let targets;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
  }
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  let id = 1; const pending = new Map();
  ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = id++; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable"); await send("Runtime.enable");
  for (const c of cookies) await send("Network.setCookie", c);
  const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 800, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: `${base}/pages/${pageId}` });
  // 固定 4.5 s 在冷启动 + 接口抖动时会假失败（正文未到时判 "no content el"）；改为轮询正文出现，断言不变。
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await ev(`!!(document.querySelector('.md-html') || document.querySelector('.reader-body .md'))`)) break;
  }
  await sleep(400);
  const mob = await ev(measure);
  const mobCol = mob.w - (mob.padL ?? 0) - (mob.padR ?? 0);

  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(1200);
  const desk = await ev(measure);

  const r1 = !!mob && !mob.err && mobCol >= 300;
  const r2 = !!desk && !desk.err && desk.padL >= 24 && desk.padR >= 24;
  console.log(JSON.stringify({ mob, mobCol, desk }));
  process.exit(r1 && r2 ? 0 : 1);
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
}
