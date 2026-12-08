// 知识图谱交互探针：主题色、按需呼吸、hover/click 放大、邻居高亮、键盘、减少动态、移动端。
// 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-graph-interact.sh
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 10900 + (process.pid % 300);
const PALETTE = ["#38bdf8", "#6366f1", "#a78bfa", "#f472b6", "#fb7185", "#f59e0b", "#84cc16", "#2dd4bf", "#22d3ee", "#60a5fa", "#c084fc", "#f87171"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp01 = (n) => Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
const hexRgb = (hex) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const mixColor = (hex, target, amount) => {
  const a = hexRgb(hex), b = hexRgb(target), t = clamp01(amount);
  return "#" + a.map((v, i) => Math.round(v * (1 - t) + b[i] * t).toString(16).padStart(2, "0")).join("");
};
const strengthColor = (hex, strength, dark) => mixColor(hex, dark ? "#ffffff" : "#172033", (clamp01(strength) - 0.5) * (dark ? 0.24 : 0.2));
const edgeStrength = (kind, weight) => {
  if (kind === "link" || !Number.isFinite(weight)) return kind === "link" ? 0.5 : 0;
  return clamp01((weight - (kind === "semantic" ? 0.8 : 0.35)) / (kind === "semantic" ? 0.2 : 0.65));
};
const expectedColor = (api, node) => {
  const clusters = [...api.clusters].sort((a, b) => b.size - a.size || a.id.localeCompare(b.id));
  const baseColor = PALETTE[clusters.findIndex((c) => c.id === node.clusterId) % PALETTE.length];
  const sums = new Map(), counts = new Map();
  for (const edge of api.edges) {
    if (edge.kind === "link") continue;
    const value = edgeStrength(edge.kind, edge.weight);
    sums.set(edge.from, (sums.get(edge.from) ?? 0) + value);
    sums.set(edge.to, (sums.get(edge.to) ?? 0) + value);
    counts.set(edge.from, (counts.get(edge.from) ?? 0) + 1);
    counts.set(edge.to, (counts.get(edge.to) ?? 0) + 1);
  }
  const maxDegree = Math.max(0, ...api.nodes.map((n) => n.degree));
  const relation = maxDegree > 0 ? clamp01(Math.log1p(node.degree) / Math.log1p(maxDegree)) : 0;
  const count = counts.get(node.id) ?? 0;
  const content = count > 0 ? clamp01((sums.get(node.id) ?? 0) / count) : relation;
  return strengthColor(baseColor, clamp01(content * 0.65 + relation * 0.35), true);
};

const login = await fetch(`${base}/auth/login`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
const cookies = (login.headers.getSetCookie?.() ?? []).map((c) => {
  const p = c.split(";")[0], i = p.indexOf("=");
  return { name: p.slice(0, i), value: p.slice(i + 1), domain: "127.0.0.1", path: "/" };
});
const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
const api = await (await fetch(`${base}/graph?limit=300`, { headers: { cookie } })).json();
if (!api.nodes?.length) throw new Error("graph API empty");
const profile = mkdtempSync(join(tmpdir(), "kh-gint-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
try {
  let targets;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.some((t) => t.type === "page")) break; } catch {}
  }
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  let id = 1;
  const pending = new Map(), errors = [];
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails?.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push("console.error");
  });
  const send = (method, params = {}) => new Promise((res) => { const i = id++; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
  const waitFor = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await ev(expression)) return true; await sleep(100); }
    return false;
  };
  const graph = () => ev(`(() => { const c = document.querySelector('.graph-canvas-wrap canvas'); return c?.__graph ?? null; })()`);
  const waitGraph = async (count = api.nodes.length) => waitFor(`(() => { const g = document.querySelector('.graph-canvas-wrap canvas')?.__graph; return !!g && g.nodes.length === ${count} && g.rect.width > 0 && g.nodes.some(n => n.visible); })()`);
  const point = async (nodeId) => ev(`(() => { const g = document.querySelector('.graph-canvas-wrap canvas')?.__graph; const n = g?.nodes.find(n => n.id === ${JSON.stringify(nodeId)} && n.visible); return n ? { x: g.rect.left + n.x, y: g.rect.top + n.y } : null; })()`);
  const move = (x, y) => send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  const click = async (x, y) => {
    await move(x, y);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(`var/graph-ui/${name}`, Buffer.from(s.data, "base64"));
  };

  await send("Page.enable"); await send("Runtime.enable");
  for (const c of cookies) await send("Network.setCookie", c);
  await send("Emulation.setDeviceMetricsOverride", { width: 1912, height: 1068, deviceScaleFactor: 2, mobile: false });
  await send("Page.navigate", { url: `${base}/graph` });
  await ev(`localStorage.setItem('kh.theme','dark'); document.documentElement.dataset.theme='dark'; true`);
  await send("Page.navigate", { url: `${base}/graph` });
  if (!await waitGraph()) throw new Error("graph canvas not ready");
  mkdirSync("var/graph-ui", { recursive: true });
  await shot("graph-tech-dark.png");

  let state = await graph();
  const visible = state.nodes.filter((n) => n.visible);
  const xs = visible.map((n) => n.x), ys = visible.map((n) => n.y);
  const centered = Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - state.rect.width / 2) <= 30 &&
    Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - state.rect.height / 2) <= 30;
  const layoutBefore = await ev(`document.querySelector('.graph-canvas-wrap canvas').__layout`);
  await sleep(1200);
  const stable = layoutBefore !== null && JSON.stringify(layoutBefore) === JSON.stringify(await ev(`document.querySelector('.graph-canvas-wrap canvas').__layout`));
  const idleStopped = !state.animating;
  const scaleBefore = await ev(`document.querySelector('.graph-canvas-wrap canvas').__scale`);
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: state.rect.left + state.rect.width / 2, y: state.rect.top + state.rect.height / 2, deltaX: 0, deltaY: -240 });
  await sleep(400);
  const scaleAfter = await ev(`document.querySelector('.graph-canvas-wrap canvas').__scale`);
  const zoomed = scaleAfter > scaleBefore;

  const top = [...api.nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id)).find((n) => visible.some((v) => v.id === n.id));
  let p = await point(top.id);
  const colorWant = expectedColor(api, top);
  state = await graph();
  const rendered = state.nodes.find((n) => n.id === top.id);
  const themeColor = rendered?.color === colorWant;
  const pixel = await ev(`(() => {
    const c = document.querySelector('.graph-canvas-wrap canvas'), g = c.__graph, n = g.nodes.find(n => n.id === ${JSON.stringify(top.id)});
    const dpr = c.width / g.rect.width, x = Math.round(n.x * dpr), y = Math.round((n.y + n.radius * 0.45) * dpr);
    const d = c.getContext('2d').getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2], d[3]];
  })()`);
  const colorDistance = Math.abs(pixel[0] - hexRgb(colorWant)[0]) + Math.abs(pixel[1] - hexRgb(colorWant)[1]) + Math.abs(pixel[2] - hexRgb(colorWant)[2]);
  const pixelColor = pixel[3] > 0 && colorDistance < 150;

  await move(p.x, p.y);
  const hoverReady = await waitFor(`(() => { const g = document.querySelector('.graph-canvas-wrap canvas')?.__graph; const n = g?.nodes.find(n => n.id === ${JSON.stringify(top.id)}); return n?.scale > 1.29 && g.hoverId === ${JSON.stringify(top.id)}; })()`);
  const halos = [];
  for (let i = 0; i < 16; i++) { halos.push((await graph()).nodes.find((n) => n.id === top.id).haloRadius); await sleep(100); }
  const breath = Math.max(...halos) - Math.min(...halos) > 1;
  const hovered = hoverReady && breath;
  await shot("graph-tech-hover.png");

  p = await point(top.id);
  await click(p.x, p.y);
  const selectedReady = await waitFor(`(() => { const g = document.querySelector('.graph-canvas-wrap canvas')?.__graph; const n = g?.nodes.find(n => n.id === ${JSON.stringify(top.id)}); return g.selectedId === ${JSON.stringify(top.id)} && n?.scale > 1.39 && !!document.querySelector('.graph-detail'); })()`);
  state = await graph();
  const neighbors = new Set(api.edges.filter((e) => e.from === top.id || e.to === top.id).map((e) => e.from === top.id ? e.to : e.from));
  const neighborDim = state.nodes.filter((n) => neighbors.has(n.id)).every((n) => n.dim === 1);
  const unrelatedDim = state.nodes.filter((n) => n.id !== top.id && !neighbors.has(n.id)).every((n) => n.dim < 0.5);
  const panel = await ev(`(() => { const p = document.querySelector('.graph-detail'); return p ? { title: p.querySelector('.gd-title')?.textContent, summary: p.querySelector('.gd-summary')?.textContent ?? '' } : null; })()`);
  const panelOk = panel?.title === top.title && panel.summary.trim() === (top.summary?.trim() || "暂无摘要。");
  const selected = selectedReady && neighborDim && unrelatedDim && panelOk;
  await shot("graph-tech-selected.png");

  await click(state.rect.left + 8, state.rect.top + 8);
  await move(state.rect.left + 2, state.rect.top + 2);
  const stopped = await waitFor(`(() => { const g = document.querySelector('.graph-canvas-wrap canvas')?.__graph; return g.selectedId === null && g.hoverId === null && !g.animating && g.nodes.every(n => Math.abs(n.scale - 1) < 0.002); })()`);
  const stoppedState = await graph();

  await ev(`document.querySelector('.graph-canvas-wrap canvas').focus(); true`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const keyboard = await waitFor(`document.querySelector('.graph-detail') && document.querySelector('.graph-canvas-wrap canvas').__graph.selectedId`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await ev(`document.querySelector('.graph-canvas-wrap canvas').blur(); true`);

  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const reducedReady = await waitFor(`document.querySelector('.graph-canvas-wrap canvas')?.__graph?.reducedMotion === true`);
  await ev(`document.querySelector('.graph-canvas-wrap canvas').focus(); true`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await sleep(300);
  state = await graph();
  const reduced = reducedReady && !state.animating && state.nodes.filter((n) => n.id === state.selectedId).every((n) => n.scale === 1.4 && n.pulse === 0);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await ev(`document.querySelector('.graph-canvas-wrap canvas').blur(); true`);
  await send("Emulation.setEmulatedMedia", { features: [] });

  await ev(`localStorage.setItem('kh.theme','light'); document.documentElement.dataset.theme='light'; document.documentElement.style.colorScheme='light'; true`);
  const lightReady = await waitFor(`document.querySelector('.graph-canvas-wrap canvas')?.__graph?.dark === false`);
  const corner = await ev(`(() => { const c = document.querySelector('.graph-canvas-wrap canvas'); const d = c.getContext('2d').getImageData(4, 4, 1, 1).data; return [d[0],d[1],d[2],d[3]]; })()`);
  const themeOk = lightReady && corner[0] > 235 && corner[1] > 235 && corner[2] > 235;
  const lightState = await graph();
  await shot("graph-tech-light.png");

  await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 2, mobile: true });
  const mobileReady = await waitFor(`document.documentElement.dataset.khViewport === 'mobile' && document.querySelector('.graph-canvas-wrap canvas')?.__graph?.rect?.width === 393`);
  const collapsed = await ev(`(() => { const t = getComputedStyle(document.querySelector('.graph-legend-toggle')), b = getComputedStyle(document.querySelector('.graph-legend-body')); return t.display !== 'none' && b.display === 'none'; })()`);
  await ev(`document.querySelector('.graph-legend-toggle').click(); true`);
  const expanded = await ev(`(() => { const e = document.querySelector('.graph-legend-body'), r = e.getBoundingClientRect(); return getComputedStyle(e).display !== 'none' && e.scrollWidth <= e.clientWidth + 1 && r.left >= 0 && r.right <= innerWidth + 1; })()`);
  await ev(`document.querySelector('.graph-legend-toggle').click(); true`);
  state = await graph();
  const mobileNode = state.nodes.find((n) => n.visible && n.x > 30 && n.y > 30 && n.x < state.rect.width - 30 && n.y < state.rect.height - 60);
  p = mobileNode ? await point(mobileNode.id) : null;
  if (p) await click(p.x, p.y);
  const mobileDetail = await waitFor(`(() => { const r = document.querySelector('.graph-detail')?.getBoundingClientRect(); return !!r && r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1; })()`);
  const mobile = mobileReady && collapsed && expanded && mobileDetail;
  await shot("graph-tech-mobile.png");

  const result = { centered, stable, idleStopped, zoomed, themeColor, pixelColor, colorDistance, hovered, breathRange: Math.round((Math.max(...halos) - Math.min(...halos)) * 100) / 100, selected, stopped, keyboard, reduced, themeOk, mobile, errors,
    debug: { stopped: stoppedState && { selectedId: stoppedState.selectedId, hoverId: stoppedState.hoverId, keyboardId: stoppedState.keyboardId, animating: stoppedState.animating, scales: stoppedState.nodes.filter((n) => n.scale !== 1).map((n) => [n.id, n.scale]) },
      light: lightState && { dark: lightState.dark, selectedId: lightState.selectedId, hoverId: lightState.hoverId, keyboardId: lightState.keyboardId, animating: lightState.animating, sample: lightState.nodes.slice(0, 3) },
      mobile: { mobileReady, collapsed, expanded, mobileDetail, viewport: await ev(`document.documentElement.dataset.khViewport`), legend: await ev(`(() => { const e = document.querySelector('.graph-legend-body'); return e ? { display: getComputedStyle(e).display, sw: e.scrollWidth, cw: e.clientWidth, rect: e.getBoundingClientRect().toJSON() } : null; })()`) } } };
  const pass = centered && stable && idleStopped && zoomed && themeColor && pixelColor && hovered && selected && stopped && keyboard && reduced && themeOk && mobile && errors.length === 0;
  console.log(JSON.stringify(result));
  process.exit(pass ? 0 : 1);
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
}
