// 知识图谱 UI 验收：工作台图谱视图（渲染/图例/类型过滤/空间过滤/深色）+ 阅读页相关面板。
// 无写操作、不改线上数据；截图落 var/graph-ui。
// Windows 侧运行：node tools/probe-graph-ui.mjs [baseUrl]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 10100 + (process.pid % 300);
const OUT = "var/graph-ui";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log("[probe-graph-ui]", ...a);
let pass = 0;
let fail = 0;
const chk = (name, okv, detail = "") => {
  if (okv) {
    console.log(`PASS  ${name}`);
    pass += 1;
  } else {
    console.log(`FAIL  ${name}  ${detail}`);
    fail += 1;
  }
};
setTimeout(() => {
  log("watchdog 150s");
  process.exit(2);
}, 150_000).unref();

const login = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => {
  const p = c.split(";")[0];
  const i = p.indexOf("=");
  return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
});
const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
chk("登录拿到会话", cookies.length > 0, `cookies=${cookies.length}`);
const api = async (p) => (await fetch(`${base}${p}`, { headers: { cookie } })).json();

// 期望值全部从 API 取，UI 只做呈现比对（limit 与页面一致 = 300）
const full = await api("/graph?limit=300");
const ltKinds = await api("/graph?limit=300&kinds=link,topic");
const top = [...full.nodes].sort((a, b) => b.degree - a.degree)[0];
const related = top ? await api(`/pages/${top.id}/related?limit=5`) : { items: [] };
chk("API 基线非空", full.nodes.length > 0 && full.edges.length > 0 && !!top, `nodes=${full.nodes.length}`);

const profile = mkdtempSync(join(tmpdir(), "kh-grui-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1600,900", "about:blank"], { stdio: "ignore" });
const bad = [];
const consoleErrs = [];
const shot = async (send, name) => {
  const s = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, name), Buffer.from(s.data, "base64"));
};
const parseStats = (txt) => {
  const m = /(\d+) 页 · (\d+) 条边 · (\d+) 个主题簇/.exec(txt ?? "");
  return m ? { nodes: +m[1], edges: +m[2], clusters: +m[3] } : null;
};
try {
  let targets;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (targets.some((t) => t.type === "page")) break;
    } catch {}
  }
  const page = targets?.find((t) => t.type === "page");
  if (!page) throw new Error("CDP 未就绪");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m.result);
      pending.delete(m.id);
      return;
    }
    if (m.method === "Network.responseReceived" && m.params.response.status >= 400)
      bad.push({ status: m.params.response.status, url: m.params.response.url.slice(-90) });
    if (m.method === "Runtime.exceptionThrown")
      consoleErrs.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")
      consoleErrs.push(m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 200));
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = id++;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const evalJs = async (expression, awaitPromise = false) =>
    (await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true })).result?.value;
  const waitFor = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evalJs(expression)) return true;
      await sleep(100);
    }
    return false;
  };
  await send("Network.enable");
  await send("Page.enable");
  await send("Runtime.enable");
  for (const c of cookies) await send("Network.setCookie", c);
  mkdirSync(OUT, { recursive: true });

  // U-01 图谱视图渲染 + 统计/图例与 API 一致
  await send("Page.navigate", { url: `${base}/graph` });
  await waitFor(`document.querySelector('.graph-canvas-wrap canvas')?.__graph?.nodes?.length === ${full.nodes.length} && document.querySelector('.graph-toolbar .hint')?.textContent?.includes('${full.edges.length} 条边')`);
  const g1 = await evalJs(`(() => {
    const c = document.querySelector('.graph-canvas-wrap canvas');
    return {
      path: location.pathname,
      canvas: c ? c.width + 'x' + c.height : null,
      painted: c ? c.toDataURL('image/png').length > 5000 && c.__graph.nodes.some(n => n.visible) : false,
      stats: document.querySelector('.graph-toolbar .hint')?.textContent ?? null,
      legend: [...document.querySelectorAll('.graph-cluster')].map(b => b.textContent.trim()),
      help: !!document.querySelector('.graph-help'),
      empty: document.querySelector('.graph-root .empty')?.textContent ?? null
    };
  })()`);
  const s1 = parseStats(g1?.stats);
  const legendWant = Math.min(12, full.clusters.length);
  chk(
    "U-01 图谱渲染：canvas 有内容、统计与图例对得上 API",
    g1?.path === "/graph" && g1?.painted && !!s1 &&
      s1.nodes === full.nodes.length && s1.edges === full.edges.length && s1.clusters === full.clusters.length &&
      g1.legend.length === legendWant && g1.legend.every((t) => t.length > 0) && !g1.empty,
    JSON.stringify({ g1: g1?.stats, api: { n: full.nodes.length, e: full.edges.length, c: full.clusters.length }, legend: g1?.legend?.length }),
  );
  await shot(send, "graph.png");

  // U-02 取消「相似」：仅引用+主题；统计应对上 kinds=link,topic
  const g2 = await evalJs(`(async () => {
    document.querySelectorAll('.graph-kind input')[1].click();
    return { stats: document.querySelector('.graph-toolbar .hint')?.textContent ?? null,
             checked: [...document.querySelectorAll('.graph-kind input')].map(i => i.checked) };
  })()`, true);
  await waitFor(`document.querySelector('.graph-toolbar .hint')?.textContent?.includes('${ltKinds.edges.length} 条边') && [...document.querySelectorAll('.graph-kind input')].map(i => i.checked).join(',') === 'true,false,true'`);
  g2.stats = await evalJs(`document.querySelector('.graph-toolbar .hint')?.textContent ?? null`);
  const s2 = parseStats(g2?.stats);
  chk(
    "U-02 类型过滤：关「相似」后边数＝API link+topic",
    JSON.stringify(g2?.checked) === JSON.stringify([true, false, true]) && !!s2 && s2.edges === ltKinds.edges.length,
    JSON.stringify({ stats: g2?.stats, want: ltKinds.edges.length, checked: g2?.checked }),
  );

  // U-03 空间过滤：选第一个空间，统计应对上同空间+当前类型过滤的 API
  const opt1 = await evalJs(`(() => {
    const sel = document.querySelector('.field-inline select');
    return { value: sel.options[1]?.value ?? '', name: sel.options[1]?.textContent ?? '' };
  })()`);
  const scoped = opt1?.value ? await api(`/graph?limit=300&kinds=link,topic&spaceIds=${opt1.value}`) : { nodes: [], edges: [] };
  const sid5 = await evalJs(`(() => {
    const sel = document.querySelector('.field-inline select');
    sel.value = sel.options[1].value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { space: sel.selectedOptions[0]?.textContent };
  })()`);
  await waitFor(`document.querySelector('.graph-toolbar .hint')?.textContent?.includes('${scoped.nodes.length} 页') && document.querySelector('.graph-toolbar .hint')?.textContent?.includes('${scoped.edges.length} 条边')`);
  sid5.stats = await evalJs(`document.querySelector('.graph-toolbar .hint')?.textContent ?? null`);
  const s3 = parseStats(sid5?.stats);
  chk(
    "U-03 空间过滤：单选空间后统计＝API 同空间",
    !!s3 && s3.nodes === scoped.nodes.length && s3.edges === scoped.edges.length,
    JSON.stringify({ stats: sid5?.stats, space: opt1?.name, api: { n: scoped.nodes.length, e: scoped.edges.length } }),
  );

  // U-04 复原筛选
  let g4 = await evalJs(`(() => {
    document.querySelectorAll('.graph-kind input')[1].click();
    const sel = document.querySelector('.field-inline select');
    sel.value = '';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await waitFor(`document.querySelector('.graph-toolbar .hint')?.textContent?.includes('${full.edges.length} 条边') && document.querySelector('.field-inline select')?.value === ''`);
  g4 = await evalJs(`({ stats: document.querySelector('.graph-toolbar .hint')?.textContent ?? null })`);
  const s4 = parseStats(g4?.stats);
  chk("U-04 复原筛选：回到全量统计", !!s4 && s4.edges === full.edges.length, g4?.stats ?? "");

  // U-05 阅读页相关面板
  await send("Page.navigate", { url: `${base}/pages/${top.id}` });
  await sleep(4800);
  const r5 = await evalJs(`(() => {
    const items = [...document.querySelectorAll('.related-item')];
    return {
      head: document.querySelector('.reader-head h1')?.textContent ?? '',
      n: items.length,
      kinds: items.map(i => i.querySelector('.related-kind')?.textContent?.trim() ?? ''),
      spaces: items.map(i => i.querySelector('.related-space')?.textContent?.trim() ?? ''),
      titles: items.map(i => i.querySelector('.related-title')?.textContent?.trim() ?? '')
    };
  })()`);
  chk(
    "U-05 阅读页相关面板：条目与 API 一致、类型/空间齐全",
    r5 && r5.n === related.items.length && r5.n > 0 && r5.n <= 5 &&
      r5.kinds.every((k) => /^(引用|相似|主题)(·(引用|相似|主题))*$/.test(k)) &&
      r5.spaces.every((s) => s.length > 0) && r5.titles.every((t) => t.length > 0),
    JSON.stringify({ ui: r5?.n, api: related.items.length, kinds: r5?.kinds?.slice(0, 3) }),
  );
  await shot(send, "reader-related.png");

  // U-06 深色主题
  await evalJs(`localStorage.setItem('kh.theme','dark'); true`);
  await send("Page.navigate", { url: `${base}/graph` });
  await waitFor(`document.querySelector('.graph-canvas-wrap canvas')?.__graph?.dark === true && document.querySelector('.graph-canvas-wrap canvas')?.__graph?.nodes?.some(n => n.visible)`);
  const d6 = await evalJs(`(() => {
    const c = document.querySelector('.graph-canvas-wrap canvas');
    return { theme: document.documentElement.dataset.theme, painted: c ? c.toDataURL('image/png').length > 5000 && c.__graph.nodes.some(n => n.visible) : false };
  })()`);
  chk("U-06 深色主题：图谱照常渲染", d6?.theme === "dark" && d6?.painted, JSON.stringify(d6));
  await shot(send, "graph-dark.png");
  await evalJs(`localStorage.setItem('kh.theme','light'); true`);

  chk("U-07 无失败请求", bad.length === 0, JSON.stringify(bad.slice(0, 6)));
  chk("U-08 无控制台报错", consoleErrs.length === 0, JSON.stringify(consoleErrs.slice(0, 4)));
} catch (err) {
  chk("探针执行", false, String(err));
} finally {
  try {
    execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);