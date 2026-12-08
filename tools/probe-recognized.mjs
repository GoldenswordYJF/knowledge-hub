// 识别内容摘要面板验收：图片/语音/纯图 PDF 显示，带文本层的 PDF 不显示。
// Windows 侧运行：node tools/probe-recognized.mjs [baseUrl] [apiBase] [imageId] [audioId] [ocrPdfId] [textPdfId]
// 权威入口是 tools/probe-recognized.sh：它现造纯图 PDF 夹具、按 DB 查现存活样本页再把 id 传进来。
// 下面的默认值只是手工快跑用，语料里的夹具页会被回收站清除动到（2026-11-28 R-1061 就清掉了原 ocrPdf 夹具），失效时以 .sh 为准。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const ids = {
  image: process.argv[4] ?? "01a1fe4a-a10d-763c-b919-c2eaadcc9b92",
  audio: process.argv[5] ?? "01a203ce-5640-7db0-927d-015f5589d206",
  ocrPdf: process.argv[6] ?? "01a206d7-26c4-7894-a936-e49408ce8744",
  textPdf: process.argv[7] ?? "01a20777-169c-7765-8c85-d662bc223fb9",
};
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9400 + (process.pid % 400);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[probe-recognized]", ...a);
const OUT = "var/recognized";
setTimeout(() => { log("watchdog 120s"); process.exit(2); }, 120_000).unref();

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

const probeExpr = `(() => {
  const box = document.querySelector('.extract');
  if (!box) return { has: false };
  const body = box.querySelector('.extract-body');
  return {
    has: true,
    label: box.querySelector('.extract-head b')?.textContent ?? '',
    meta: box.querySelector('.extract-meta')?.textContent ?? '',
    body: body?.textContent ?? '',
    clamped: body ? getComputedStyle(body).webkitLineClamp : '',
    hasToggle: !!box.querySelector('.extract-head button'),
    expanded: box.classList.contains('open'),
  };
})()`;

async function main() {
  const cookiePairs = await login();
  const cookies = cookiePairs.map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-recognized-"));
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

    const open = async (path) => {
      await cdp.send("Page.navigate", { url: `${base}${path}` });
      let mounted = false;
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        const r = await cdp.send("Runtime.evaluate", {
          expression: `!!document.querySelector('.reader') && document.readyState === 'complete'`,
          returnByValue: true,
        });
        if (r.result.value) { mounted = true; break; }
      }
      await sleep(800);
      const r = await cdp.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true });
      return { ...(r.result.value ?? {}), mounted };
    };
    const shot = async (name) => {
      try {
        mkdirSync(OUT, { recursive: true });
        const r = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.data, "base64"));
      } catch (e) {
        log(`screenshot ${name} failed: ${e.message}`);
      }
    };

    const out = { cases: {}, reasons: [], pass: false };
    const expect = (name, got, cond, msg) => {
      out.cases[name] = got;
      if (!cond) out.reasons.push(`${name}: ${msg}`);
    };

    const img = await open(`/pages/${ids.image}`);
    expect("image", img, img.has && img.label === "识别内容" && /OCR · \d+ 字/.test(img.meta), "缺识别摘要或口径不符");
    await shot("image");
    if (img.has && img.hasToggle) {
      await cdp.send("Runtime.evaluate", { expression: `document.querySelector('.extract-head button')?.click()` });
      await sleep(200);
      const after = await cdp.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true });
      expect("image-expand", after.result.value, after.result.value.expanded && after.result.value.body.length > 220, "展开后未显示全文");
      await shot("image-expanded");
    }

    const aud = await open(`/pages/${ids.audio}`);
    expect("audio", aud, aud.has && aud.label === "语音转写" && /ASR · \d+ 段/.test(aud.meta), "缺转写摘要或口径不符");
    await shot("audio");

    const pdf = await open(`/pages/${ids.ocrPdf}`);
    expect("ocr-pdf", pdf, pdf.has && pdf.label === "识别内容" && /OCR · \d+\/\d+ 页/.test(pdf.meta), "纯图 PDF 缺识别摘要");
    await shot("ocr-pdf");

    const plain = await open(`/pages/${ids.textPdf}`);
    // 夹具页被清除时 .reader 不挂载、probeExpr 只剩 has:false，负向断言会假过 —— 必须先确认页面真的打开了
    expect("text-pdf-silent", plain, plain.mounted && !plain.has, plain.mounted ? "带文本层 PDF 不应显示识别摘要" : "文本层 PDF 夹具页未挂载（夹具缺失）");

    out.pass = out.reasons.length === 0;
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });