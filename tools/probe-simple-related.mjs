// 简洁模式「无答案 → 相关文件清单」探针：手机 390×844 下发一个门禁判死的关键词，
// 断言拒答气泡后仍列出 ≥1 条文件卡（点击可进页）。0=PASS。
// 缺省题用「紫色河马的迁徙路线」：语料外、重排分低于阈值，拒答路径稳定。
// 「无人机」这类有资料的裸关键词自 R-1134 起会补一次主题综述直接作答，不再走这条兜底，
// 要看那条链路用 --with-citations（同一轮里再问一句，断言只出引用卡、不出文件清单）。
// 运行：node tools/probe-simple-related.mjs [baseUrl] [query] [--with-citations]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2).filter((a) => a !== "--with-citations");
const withCitations = process.argv.includes("--with-citations");
const base = args[0] ?? "http://127.0.0.1:5173";
const q = args[1] ?? "紫色河马的迁徙路线";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 10970 + (process.pid % 300);
const W = 390, H = 844;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (id, ok, detail) => { results.push({ id, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`); };
setTimeout(() => { console.error("watchdog 180s"); process.exit(2); }, 180_000).unref();

const login = await fetch(`${base}/auth/login`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "Adm1nPassw0rd!23" }),
});
if (!login.ok) { console.error("login", login.status); process.exit(2); }
const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => {
  const p = c.split(";")[0];
  const i = p.indexOf("=");
  return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
});

const profile = mkdtempSync(join(tmpdir(), "kh-simplerel-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
let exitCode = 1;
try {
  let targets;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
  }
  const page = targets?.find((t) => t.type === "page");
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  let id = 1; const pending = new Map();
  ws.addEventListener("message", (evt) => { const m = JSON.parse(evt.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = id++; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable"); await send("Runtime.enable");
  for (const c of cookies) await send("Network.setCookie", c);
  const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.value;

  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 2, mobile: true });

  const ask = async (question) => {
    await send("Page.navigate", { url: `${base}/simple` });
    await sleep(4000);
    const typed = await ev(`(() => {
      const ta = document.querySelector('.composer textarea');
      if (!ta) return 'no-textarea';
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(question)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    check("S-01 输入框可写", typed === "ok", `typed=${typed}`);
    await sleep(300);
    await ev(`(() => { const b = document.querySelector('.composer .btn-primary'); if (b) b.click(); return !!b; })()`);
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      const st = await ev(`(() => {
        const as = [...document.querySelectorAll('.msg-assistant')];
        const last = as[as.length - 1];
        if (!last) return null;
        const cards = [...last.querySelectorAll('.cite-card')].map((c) => ({
          idx: c.querySelector('.idx')?.textContent ?? '',
          t: c.querySelector('.t')?.textContent ?? '',
        }));
        return { bubble: (last.querySelector('.bubble')?.innerText ?? '').slice(0, 200), cards, hint: last.querySelector('.hint')?.textContent ?? "" };
      })()`);
      if (st?.cards?.length && (st.cards.some((c) => c.idx === "文件") || /^c\d/.test(st.cards[0].idx))) return st;
    }
    return null;
  };

  mkdirSync("var/preview-shots", { recursive: true });
  const st = await ask(q);
  check("S-02 助手有回答", !!st && st.bubble.length > 0, st ? JSON.stringify(st.bubble.slice(0, 60)) : "no assistant");
  const fileCards = st?.cards.filter((c) => c.idx === "文件") ?? [];
  check("S-03 拒答后列相关文件", fileCards.length >= 1 && st.bubble.includes("未找到相关内容"), `files=${fileCards.length} titles=${fileCards.slice(0, 2).map((c) => c.t).join(" / ")}`);
  check("S-04 引导语存在", (st?.hint ?? "").includes("命中了关键词"), JSON.stringify(st?.hint ?? ""));
  check("S-05 文件卡无裸 HTML", !fileCards.some((c) => /<\/?b>/.test(c.t)), "titles ok");
  const shot1 = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync("var/preview-shots/simple-related.png", Buffer.from(shot1.data, "base64"));

  if (withCitations) {
    const st2 = await ask("无人机");
    const cites = st2?.cards.filter((c) => /^c\d/.test(c.idx)) ?? [];
    const files2 = st2?.cards.filter((c) => c.idx === "文件") ?? [];
    check("S-06 关键词综述只给引用", cites.length > 0 && files2.length === 0, `cites=${cites.length} files=${files2.length}`);
    const shot2 = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync("var/preview-shots/simple-citations.png", Buffer.from(shot2.data, "base64"));
  }

  exitCode = results.every((r) => r.ok) ? 0 : 1;
  console.log(`${results.filter((r) => r.ok).length}/${results.length} PASS`);
} catch (err) {
  console.error("ERR", err?.message ?? err);
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  process.exit(exitCode);
}
