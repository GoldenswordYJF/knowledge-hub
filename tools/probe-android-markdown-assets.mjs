// 验收 core:markdown 迁移后的离线富文本资产（markdown-it + KaTeX + Mermaid）与气泡高度回报。
// 直接以 HTTP 供给 assets/reader，headless Edge 注入 KHHost 桩，断言公式/图渲染、compact 类与 reportHeight。
// 用法：node tools/probe-android-markdown-assets.mjs
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = join(ROOT, "apps/android/core/markdown/src/main/assets/reader");
const OUT = join(ROOT, "var/android-markdown-assets");
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 9300 + (process.pid % 300);
const DEBUG_PORT = 9600 + (process.pid % 300);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
};

const FIXTURE = `# 公式与图表

行内公式 $E=mc^2$ 与 \\(a^2+b^2=c^2\\) 应渲染为数学排版。

$$
\\int_0^1 x^2\\,dx = \\frac{1}{3}
$$

价格 $5 和 $6 保持原样，不应被当成公式。

\`\`\`mermaid
flowchart LR
  A[问题] --> B[检索] --> C[回答]
\`\`\`
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.error("watchdog 120s"); process.exit(2); }, 120_000).unref();

function serve() {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
    const file = join(ASSETS, rel || "index.html");
    if (!file.startsWith(ASSETS) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(PORT, "127.0.0.1", () => ok(server)));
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
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`cdp timeout ${method}`)); }, 20_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

const stateExpr = `(() => {
  const body = document.body;
  const katex = document.querySelectorAll('#content .katex').length;
  const inline = document.querySelectorAll('#content .katex:not(.katex-display .katex)').length;
  const display = document.querySelectorAll('#content .katex-display').length;
  const svg = document.querySelectorAll('[data-mermaid="1"] svg').length;
  const mermaidMsg = document.querySelectorAll('.mermaid-msg').length;
  const heights = (window.__khHeights || []).slice();
  return {
    ready: !!(window.KHReader && window.KHReader.render),
    katex, inline, display, svg, mermaidMsg, heights,
    bodyHeight: body ? Math.ceil(body.getBoundingClientRect().height) : -1,
    scrollHeight: document.documentElement.scrollHeight,
    compact: body.classList.contains('compact'),
    currencyKept: body.innerText.includes('$5 和 $6'),
  };
})()`;

async function main() {
  const server = await serve();
  const profile = mkdtempSync(join(tmpdir(), "kh-md-assets-"));
  const edge = spawn(EDGE, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    "--window-size=420,900", "about:blank",
  ], { stdio: "ignore" });
  const stop = () => {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    server.close();
    setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch {} }, 2000).unref();
  };
  try {
    let targets;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try {
        targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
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
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__khHeights=[];window.KHHost={reportHeight:function(h){window.__khHeights.push(h);}};",
    });
    const evalJs = async (expression) =>
      (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;

    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/index.html` });
    let state = null;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      state = await evalJs(stateExpr);
      if (state?.ready) break;
    }
    if (!state?.ready) throw new Error("KHReader 未就绪");

    // 模拟 Android WebView：内容高度从 1dp 起步，每次 reportHeight 后视口高度改为回报值。
    // 这能抓住「根元素 scrollHeight 不会小于视口」导致的只增不减缺陷。
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 420, height: 1, deviceScaleFactor: 1, mobile: true,
    });
    await evalJs(
      `window.KHReader.render(${JSON.stringify(FIXTURE)},{dark:false,text:'#1F2328',muted:'#57606A',` +
      `link:'#0969DA',codeBg:'#F6F8FA',border:'#D0D7DE',compact:true});true`,
    );
    let applied = 1;
    const timeline = [];
    for (let i = 0; i < 80; i++) {
      await sleep(120);
      state = await evalJs(stateExpr);
      const reported = state.heights.length ? state.heights[state.heights.length - 1] : 0;
      timeline.push({ applied, reported, bodyHeight: state.bodyHeight, heights: state.heights.length });
      if (reported && reported !== applied) {
        applied = reported;
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 420, height: Math.max(1, reported), deviceScaleFactor: 1, mobile: true,
        });
      }
    }
    await sleep(400);
    state = await evalJs(stateExpr);

    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "timeline.json"), JSON.stringify(timeline, null, 2));
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    writeFileSync(join(OUT, "reader.png"), Buffer.from(shot.data, "base64"));

    const heights = state.heights;
    const lastHeight = heights.length ? heights[heights.length - 1] : 0;
    const reasons = [];
    const expect = (name, cond, msg) => { if (!cond) reasons.push(`${name}: ${msg}`); };
    expect("katex-inline", state.inline >= 2, `行内公式 ${state.inline} 个`);
    expect("katex-display", state.display >= 1, "块级公式未渲染");
    expect("mermaid-svg", state.svg >= 1, "mermaid 未画出 SVG");
    expect("mermaid-failed", state.mermaidMsg === 0, "mermaid 降级/失败");
    expect("compact-class", state.compact === true, "compact 类未生效");
    expect("currency-kept", state.currencyKept === true, "$5/$6 价格被误渲染");
    expect("height-reported", heights.length >= 3, `仅回报 ${heights.length} 次高度`);
    expect("height-shrinks", heights.length > 1 && Math.min(...heights) < Math.max(...heights),
      `高度只增不减：${heights.join(",")}`);
    expect("height-accurate", Math.abs(lastHeight - state.bodyHeight) <= 1,
      `最后回报 ${lastHeight} 与 body 高度 ${state.bodyHeight} 不一致`);

    const out = { state, heights, applied, timeline: join(OUT, "timeline.json"), shot: join(OUT, "reader.png"), pass: reasons.length === 0, reasons };
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.pass ? 0 : 1);
  } finally {
    stop();
  }
}

main().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
