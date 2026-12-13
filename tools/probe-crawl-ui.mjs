// 网页剪藏 UI 验收：工作台/简洁模式入口 + webclip 阅读页（来源/抓取时间/只读/正文）+ 抓取中占位。
// Windows 侧运行：node tools/probe-crawl-ui.mjs [baseUrl] [apiBase] [readyPageId] [fetchingPageId]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const readyId = process.argv[4];
const fetchingId = process.argv[5];
const snapId = process.argv[6];
const htmlId = process.argv[7];
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9800 + (process.pid % 400);
const OUT = "var/crawl-ui";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error("[probe-crawl-ui]", ...a);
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

const readyExpr = `(() => {
  const reader = document.querySelector('.reader');
  if (!reader) return { has: false };
  const meta = (reader.querySelector('.reader-meta')?.textContent ?? '');
  const link = reader.querySelector('.reader-meta a');
  const pdf = [...reader.querySelectorAll('.reader-head button')].find((b) => b.textContent.includes('下载 PDF'));
  const printSrc = reader.querySelector('.clip-print-src');
  return {
    has: true,
    badge: reader.querySelector('.reader-meta .badge')?.textContent ?? '',
    linkHref: link?.getAttribute('href') ?? '',
    meta,
    h1: reader.querySelector('.reader-head h1')?.textContent ?? '',
    bodyText: reader.querySelector('.reader-body')?.textContent ?? '',
    editBtn: [...reader.querySelectorAll('button')].some((b) => b.textContent.trim() === '编辑'),
    pdfBtn: !!pdf,
    printSrcHidden: !!printSrc && getComputedStyle(printSrc).display === 'none',
  };
})()`;

const fetchingExpr = `(() => ({
  body: document.querySelector('.reader-body')?.textContent ?? '',
}))()`;

const clipHtmlExpr = `(() => {
  const body = document.querySelector('.reader-body .md-html');
  const main = document.querySelector('.wb-main');
  const reader = document.querySelector('.reader');
  const readerBody = document.querySelector('.reader-body');
  const mainRect = main?.getBoundingClientRect();
  const readerRect = reader?.getBoundingClientRect();
  const bodyRect = readerBody?.getBoundingClientRect();
  // 正文卡铺满的是 reader 的内容盒（reader 自带 32px/8px 横向内边距），不是 main 的整宽。
  const rcs = reader ? getComputedStyle(reader) : null;
  const padL = rcs ? parseFloat(rcs.paddingLeft) || 0 : 0;
  const padR = rcs ? parseFloat(rcs.paddingRight) || 0 : 0;
  const near = (a, b) => Math.abs(a - b) <= 1;
  return {
    has: !!body,
    table: body ? body.querySelectorAll('table').length : 0,
    cell: body?.textContent ?? '',
    imgs: body ? [...body.querySelectorAll('img')].map((i) => i.getAttribute('src')) : [],
    editBtn: [...document.querySelectorAll('.reader-head button')].some((b) => b.textContent.trim() === '编辑'),
    mainWidth: main?.clientWidth ?? 0,
    readerWidth: readerRect?.width ?? 0,
    bodyWidth: bodyRect?.width ?? 0,
    readerLeft: readerRect && mainRect ? readerRect.left - mainRect.left : -1,
    bodyLeft: bodyRect && mainRect ? bodyRect.left - mainRect.left : -1,
    readerRight: readerRect && mainRect ? mainRect.right - readerRect.right : -1,
    bodyRight: bodyRect && mainRect ? mainRect.right - bodyRect.right : -1,
    fullWidth: !!(main && readerRect && bodyRect && mainRect &&
      near(main.clientWidth, readerRect.width) &&
      near(readerRect.width - padL - padR, bodyRect.width) &&
      near(readerRect.left, mainRect.left) &&
      near(bodyRect.left, readerRect.left + padL) &&
      near(readerRect.right, mainRect.right) &&
      near(bodyRect.right, readerRect.right - padR)),
  };
})()`;

const treeLayoutExpr = `(() => {
  const tree = document.querySelector('.wb-tree');
  const main = document.querySelector('.wb-main');
  const splitter = document.querySelector('.wb-tree-splitter');
  const cat = document.querySelector('.cat-head .cat-label');
  const item = document.querySelector('.tree-row .tree-label');
  const cs = (el) => el ? getComputedStyle(el) : null;
  const catStyle = cs(cat);
  const itemStyle = cs(item);
  return {
    has: !!tree && !!main,
    splitter: !!splitter,
    treeWidth: tree?.getBoundingClientRect().width ?? 0,
    mainWidth: main?.getBoundingClientRect().width ?? 0,
    stored: Number(localStorage.getItem('kh.treeWidth')),
    catColor: catStyle?.color ?? '',
    itemColor: itemStyle?.color ?? '',
    catWeight: catStyle?.fontWeight ?? '',
    itemWeight: itemStyle?.fontWeight ?? '',
    catSize: catStyle?.fontSize ?? '',
    itemSize: itemStyle?.fontSize ?? '',
    catFamily: catStyle?.fontFamily ?? '',
    itemFamily: itemStyle?.fontFamily ?? '',
  };
})()`;

const buttonsExpr = (label) => `(() => ({
  labels: [...document.querySelectorAll('header.topbar button, header.topbar a')].map((b) => b.textContent.trim()),
  has: [...document.querySelectorAll('button')].some((b) => b.textContent.includes(${JSON.stringify(label)})),
}))()`;

async function main() {
  if (!readyId) throw new Error("缺少 readyPageId");
  const cookiePairs = await login();
  const cookies = cookiePairs.map((p) => {
    const i = p.indexOf("=");
    return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
  });
  const profile = mkdtempSync(join(tmpdir(), "kh-crawl-ui-"));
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

    const open = async (path, ready = `.reader`) => {
      await cdp.send("Page.navigate", { url: `${base}${path}` });
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        const r = await cdp.send("Runtime.evaluate", {
          expression: `!!document.querySelector('${ready}') && document.readyState === 'complete'`,
          returnByValue: true,
        });
        if (r.result.value) break;
      }
      await sleep(800);
    };
    const evalExpr = async (expression) =>
      (await cdp.send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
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

    await open("/", ".wb-tree .tree-row");
    const treeBefore = await evalExpr(treeLayoutExpr);
    expect("tree-typography", treeBefore,
      treeBefore.has && treeBefore.splitter && treeBefore.catColor && treeBefore.itemColor &&
      treeBefore.catColor !== treeBefore.itemColor && treeBefore.catWeight !== treeBefore.itemWeight &&
      treeBefore.catSize !== treeBefore.itemSize && treeBefore.catFamily !== treeBefore.itemFamily,
      "目录分类与文章标题的字体或颜色未区分");
    const splitterRect = await evalExpr(`(() => {
      const r = document.querySelector('.wb-tree-splitter')?.getBoundingClientRect();
      return r ? { x: r.left + r.width / 2, y: r.top + 40 } : null;
    })()`);
    if (!splitterRect) throw new Error("缺少目录拖拽分栏");
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed", x: splitterRect.x, y: splitterRect.y, button: "left", buttons: 1, clickCount: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: splitterRect.x + 60, y: splitterRect.y, button: "left", buttons: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: splitterRect.x + 60, y: splitterRect.y, button: "left", buttons: 0, clickCount: 1,
    });
    await sleep(250);
    const treeAfter = await evalExpr(treeLayoutExpr);
    expect("tree-resize-drag", treeAfter,
      treeAfter.treeWidth >= treeBefore.treeWidth + 30 && treeAfter.mainWidth <= treeBefore.mainWidth - 30 &&
      treeAfter.stored === Math.round(treeAfter.treeWidth),
      `拖拽后宽度未变化或未持久化 before=${treeBefore.treeWidth}/${treeBefore.mainWidth} after=${treeAfter.treeWidth}/${treeAfter.mainWidth}`);
    await shot("workbench-tree-resized");
    await open("/", ".wb-tree .tree-row");
    const treeReloaded = await evalExpr(treeLayoutExpr);
    expect("tree-resize-persist", treeReloaded,
      Math.abs(treeReloaded.treeWidth - treeAfter.treeWidth) <= 1 &&
      treeReloaded.stored === Math.round(treeAfter.treeWidth),
      "刷新后目录宽度未保持");

    await open(`/pages/${readyId}`);
    const r = await evalExpr(readyExpr);
    const entry = await evalExpr(buttonsExpr("抓取网页"));
    expect("workbench-entry", entry, entry.has, "工作台顶栏缺少抓取网页入口");
    expect("reader", r,
      r.has && r.badge === "网页剪藏" && r.linkHref.startsWith("https://example.com") &&
      r.meta.includes("抓取于") && r.h1.includes("UI 剪藏夹具 KRZ9900") &&
      r.bodyText.includes("剪藏正文关键词") && !r.editBtn && !r.pdfBtn,
      "阅读页缺少来源/抓取时间/正文，或仍可编辑");
    await shot("reader-ready");

    if (fetchingId) {
      await open(`/pages/${fetchingId}`);
      const f = await evalExpr(fetchingExpr);
      expect("fetching-placeholder", f,
        (f.body ?? "").includes("正在抓取并清洗网页正文"), "抓取中页面缺少占位提示");
      await shot("reader-fetching");
    }

    if (snapId) {
      await open(`/pages/${snapId}`);
      const s = await evalExpr(readyExpr);
      expect("pdf-download", s,
        s.has && s.pdfBtn && s.printSrcHidden && !s.editBtn,
        "有快照的剪藏页缺少「下载 PDF」按钮，或打印专用来源行在屏幕上未隐藏");
      const clickedPrint = await evalExpr(`(() => {
        window.__khPrinted = 0;
        window.print = () => { window.__khPrinted += 1; };
        const b = [...document.querySelectorAll('.reader-head button')].find((x) => x.textContent.includes('下载 PDF'));
        b?.click();
        return !!b;
      })()`);
      // 打印处理会先等正文图片加载/解码完成再 print，这里轮询直到它调用。
      let printCalls = 0;
      for (let i = 0; i < 40; i++) {
        await sleep(200);
        printCalls = (await evalExpr(`window.__khPrinted ?? 0`)) ?? 0;
        if (printCalls > 0) break;
      }
      expect("pdf-print-called", { clicked: clickedPrint, calls: printCalls },
        clickedPrint && printCalls === 1, "点击「下载 PDF」未调用 window.print");
      await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
      const media = await evalExpr(`(() => {
        const disp = (sel) => { const e = document.querySelector(sel); return e ? getComputedStyle(e).display : 'missing'; };
        return {
          topbar: disp('.topbar'), tree: disp('.wb-tree'), ai: disp('.wb-ai'),
          src: disp('.clip-print-src'),
          textChars: document.querySelector('.reader-body')?.innerText.length ?? 0,
        };
      })()`);
      expect("print-media-css", media,
        media.topbar === "none" && media.tree === "none" && media.ai === "none" &&
        media.src === "block" && media.textChars > 0,
        "打印媒体下外壳未隐藏、来源行未显示或正文为空");
      const pdf = await cdp.send("Page.printToPDF", { printBackground: true });
      const bytes = Buffer.from(pdf.data, "base64");
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, "reader-snapshot.pdf"), bytes);
      expect("print-pdf", { size: bytes.length, magic: bytes.subarray(0, 5).toString() },
        bytes.subarray(0, 5).toString() === "%PDF-" && bytes.length > 1500,
        "printToPDF 未产出有效 PDF");
      await cdp.send("Emulation.setEmulatedMedia", { media: "" });
      await shot("reader-snapshot");
    }

    if (htmlId) {
      await open(`/pages/${htmlId}`);
      const h = await evalExpr(clipHtmlExpr);
      expect("clip-html-render", h,
        h.has && h.table >= 1 && h.cell.includes("RK3588") &&
        h.imgs.length >= 1 && String(h.imgs[0]).endsWith("/preview") && !h.editBtn,
        "剪藏正文未按 HTML 渲染（表格/图片）或仍可编辑");
      expect("clip-html-fullwidth-desktop", h, h.fullWidth,
        `剪藏正文未占满预览宽度 main=${h.mainWidth} reader=${h.readerWidth} body=${h.bodyWidth}`);
      await shot("reader-html");
      await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
      const hp = await evalExpr(`(() => {
        const md = document.querySelector('.reader-body .md-html');
        const tbl = md?.querySelector('table');
        return { md: !!md, display: md ? getComputedStyle(md).display : 'missing',
                 cols: tbl ? tbl.querySelectorAll('th').length : 0 };
      })()`);
      expect("print-clip-html", hp, hp.md && hp.display !== "none" && hp.cols === 2,
        "打印媒体下剪藏 HTML 正文或表格被隐藏");
      const pdf2 = await cdp.send("Page.printToPDF", { printBackground: true });
      const bytes2 = Buffer.from(pdf2.data, "base64");
      writeFileSync(join(OUT, "reader-clip.pdf"), bytes2);
      expect("print-clip-pdf", { size: bytes2.length, magic: bytes2.subarray(0, 5).toString() },
        bytes2.subarray(0, 5).toString() === "%PDF-" && bytes2.length > 3000,
        "剪藏 HTML 页 printToPDF 未产出有效 PDF");
      await cdp.send("Emulation.setEmulatedMedia", { media: "" });

      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 393, height: 852, deviceScaleFactor: 1, mobile: true,
      });
      await open(`/pages/${htmlId}`, ".reader-body .md-html");
      const hm = await evalExpr(clipHtmlExpr);
      expect("clip-html-fullwidth-mobile", hm, hm.fullWidth,
        `手机剪藏正文未占满预览宽度 main=${hm.mainWidth} reader=${hm.readerWidth} body=${hm.bodyWidth}`);
      await shot("reader-html-mobile");
      await open("/", ".wb-tree");
      const mobileTree = await evalExpr(treeLayoutExpr);
      expect("tree-splitter-mobile-hidden", mobileTree, !mobileTree.splitter,
        "手机工作台仍显示目录拖拽分栏");
      await cdp.send("Emulation.clearDeviceMetricsOverride");
    }

    await open(`/simple`, `.simple-page`);
    const simple = await evalExpr(buttonsExpr("剪藏网页"));
    expect("simple-entry", simple, simple.has, "简洁模式缺少剪藏入口");

    out.pass = out.reasons.length === 0;
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });