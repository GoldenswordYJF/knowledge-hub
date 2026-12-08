// pptx 预览 UI 验收：证明幻灯片真的渲染在阅读区正文里（不是弹窗/新页），且图与备注可见。
// Windows 侧运行：node tools/probe-pptx-ui.mjs [webBase] [pageId]
// 依赖：tools/serve-web.mjs 已在 :5173 起好静态站并把 /pages 反代到 WSL :4000。
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const pageId = process.argv[3] ?? "01a1fe4b-1790-7f3e-ae06-9e7bf72b7062";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9400 + (process.pid % 400);
const OUT = "var/pptx-ui";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error("[probe-pptx-ui] watchdog 240s"); process.exit(2); }, 240_000).unref();

async function login() {
  const r = await fetch(`${base}/auth/login`, {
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
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      }
    });
  }
  send(method, params = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, 20_000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const probeExpr = `(() => {
  const body = document.querySelector('.reader-body');
  const doc = document.querySelector('.docx-preview.reader-docx');
  const slides = [...document.querySelectorAll('.pptx-slide')];
  const imgs = [...document.querySelectorAll('.pptx-slide img')];
  const loaded = imgs.filter((i) => i.naturalWidth > 0).length;
  const notes = [...document.querySelectorAll('details.pptx-notes')];
  const overlay = [...document.querySelectorAll('.modal,[role=dialog],[data-modal]')].filter((n) => n.contains(doc));
  const rb = body?.getBoundingClientRect();
  const db = doc?.getBoundingClientRect();
  const over = slides.filter((s) => s.getBoundingClientRect().right > db.right + 1).length;
  const hasText = slides.filter((s) => (s.textContent || '').replace(/\\s+/g, '').length > 12).length;
  const plvlCss = [...document.styleSheets].some((ss) => { try { return [...ss.cssRules].some((r) => (r.selectorText || '').includes('.plvl1')); } catch { return false; } });
  return {
    hasBody: !!body,
    inBody: !!body && !!doc && body.contains(doc),
    overlay: overlay.length,
    docRect: db ? { top: Math.round(db.top), left: Math.round(db.left), w: Math.round(db.width) } : null,
    bodyRect: rb ? { top: Math.round(rb.top), left: Math.round(rb.left), w: Math.round(rb.width) } : null,
    slides: slides.length,
    hasText,
    over,
    plvlCss,
    titles: slides.filter((s) => (s.querySelector('h2')?.textContent ?? '').trim()).slice(0, 3).map((s) => (s.querySelector('h2')?.textContent ?? '').trim().slice(0, 24)),
    levels: [...new Set([...document.querySelectorAll('.pptx-p')].map((p) => [...p.classList].find((c) => c.startsWith('plvl')) || 'plvl?'))].sort(),
    imgs: imgs.length,
    imgsLoaded: loaded,
    skip: document.querySelectorAll('.pptx-media-skip').length,
    notes: notes.length,
    notesOpen: notes.filter((n) => n.hasAttribute('open')).length,
    injected: document.querySelectorAll('.docx-preview script, .docx-preview iframe, .docx-preview [onclick]').length,
    dl: document.querySelector('.preview-toolbar a[href$="/download"]')?.getAttribute('href') ?? '',
    empty: document.querySelector('.reader-body .empty')?.textContent?.trim().slice(0, 80) ?? '',
  };
})()`;

async function main() {
  const cookies = (await login()).map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-pptx-ui-"));
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1280,900", "about:blank",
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

    await cdp.send("Page.navigate", { url: `${base}/pages/${pageId}` });
    let v = null;
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      const r = await cdp.send("Runtime.evaluate", { expression: probeExpr, returnByValue: true });
      v = r.result.value;
      if (v?.slides > 0) break;
    }
    const shot = async (name) => {
      try {
        mkdirSync(OUT, { recursive: true });
        const r = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.data, "base64"));
      } catch (e) {
        console.error(`screenshot ${name} failed: ${e.message}`);
      }
    };
    await shot("top");

    const checks = [];
    const t = (name, cond, detail) => checks.push({ name, pass: !!cond, detail });
    t("U-01 阅读区正文里挂了转换产物", v.inBody && v.hasBody, `inBody=${v.inBody} hasBody=${v.hasBody} empty="${v.empty}"`);
    t("U-02 幻灯片按页渲染且有正文", v.slides >= 2 && v.hasText >= 1, `slides=${v.slides} 有字的页=${v.hasText} 标题样例=${JSON.stringify(v.titles)}`);
    t("U-03 内联图在浏览器里解码成功", v.imgs > 0 && v.imgsLoaded === v.imgs, `${v.imgsLoaded}/${v.imgs} 张 naturalWidth>0，超预算降级占位=${v.skip}`);
    t("U-04 备注折叠可见", v.notes >= 1 && v.notesOpen === 0, `details=${v.notes} 展开=${v.notesOpen}`);
    t("U-05 下载入口仍在", v.dl.endsWith("/download"), v.dl);
    t("U-06 未以弹窗/新页呈现", v.overlay === 0, `包含产物的浮层数=${v.overlay}`);
    t("U-07 产物里无可执行节点", v.injected === 0, `script/iframe/onclick 命中=${v.injected}`);
    t("U-08 页卡不越出阅读区宽度", v.over === 0 && v.docRect && v.bodyRect && v.docRect.left >= v.bodyRect.left - 2, `溢出页卡=${v.over} doc=${JSON.stringify(v.docRect)} body=${JSON.stringify(v.bodyRect)}`);
    t("U-09 缩进档位样式在册", v.plvlCss && v.levels.every((l) => /^plvl[0-5]$/.test(l)), `CSS plvl1=${v.plvlCss} DOM 用到=${v.levels.join(",")}`);

    await cdp.send("Runtime.evaluate", { expression: `document.querySelectorAll('.pptx-slide')[${Math.max(0, v.slides - 1)}]?.scrollIntoView({block:'center'})` });
    await sleep(600);
    await shot("last-slide");

    console.log(JSON.stringify({ pageId, view: v, checks, pass: checks.every((c) => c.pass) }, null, 2));
    process.exit(checks.every((c) => c.pass) ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
