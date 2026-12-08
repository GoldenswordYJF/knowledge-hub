import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const web = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4000";
const spaceId = process.argv[4];
if (!spaceId) throw new Error("用法: node tools/probe-knowledge-graph-ui.mjs [web] [api] spaceId");
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 10950 + (process.pid % 200);
const OUT = "var/graph-ui";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nodeTypes = ["concept", "entity", "method", "component", "parameter", "conclusion"];
const relationTypes = ["is_a", "part_of", "depends_on", "implements", "uses", "produces", "has_parameter", "constrains", "causes", "contrasts_with", "applies_to"];
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
  ok ? pass++ : fail++;
};

const login = await fetch(`${apiBase}/auth/login`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
const cookies = (login.headers.getSetCookie?.() ?? []).map((cookie) => {
  const pair = cookie.split(";")[0];
  const index = pair.indexOf("=");
  return { name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/" };
});
const cookie = cookies.map((item) => `${item.name}=${item.value}`).join("; ");
check("KG-UI-00 管理员登录", cookies.length > 0, `cookies=${cookies.length}`);
const getApi = async (path) => (await fetch(`${apiBase}${path}`, { headers: { cookie } })).json();
const full = await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200`);
check("KG-UI-01 API 基线", full.nodes.length > 0 && full.edges.length > 0, `nodes=${full.nodes.length} edges=${full.edges.length}`);
if (!full.nodes.length || !full.edges.length) process.exit(1);

const profile = mkdtempSync(join(tmpdir(), "kh-kgui-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
const badRequests = [];
const consoleErrors = [];
try {
  let targets;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (targets.some((target) => target.type === "page")) break;
    } catch {}
  }
  const page = targets?.find((target) => target.type === "page");
  if (!page) throw new Error("CDP 未就绪");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
      return;
    }
    if (message.method === "Network.responseReceived" && message.params.response.status >= 400)
      badRequests.push({ status: message.params.response.status, url: message.params.response.url });
    if (message.method === "Runtime.exceptionThrown")
      consoleErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error")
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const requestId = id++;
    pending.set(requestId, resolve);
    ws.send(JSON.stringify({ id: requestId, method, params }));
  });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
  const waitFor = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evaluate(expression)) return true;
      await sleep(100);
    }
    return false;
  };
  const hint = () => evaluate("document.querySelector('.kg-toolbar .hint')?.textContent ?? ''");
  const counts = (text) => {
    const match = /(\d+)\/(\d+) 个知识点 · (\d+)\/(\d+) 条关系/.exec(text ?? "");
    return match ? match.slice(1).map(Number) : null;
  };
  const shot = async (name) => {
    const result = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, name), Buffer.from(result.data, "base64"));
  };
  const click = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  await send("Network.enable");
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  for (const item of cookies) await send("Network.setCookie", item);
  mkdirSync(OUT, { recursive: true });
  await send("Page.navigate", { url: web });
  await evaluate(`localStorage.setItem('kh.lastSpace', ${JSON.stringify(spaceId)}); localStorage.setItem('kh.theme','dark'); true`);
  await send("Page.navigate", { url: `${web}/knowledge-graph` });
  const ready = await waitFor("!!document.querySelector('.kg-canvas-wrap canvas') && document.querySelector('.kg-toolbar select')?.value !== ''");
  const initial = await evaluate(`(() => { const c=document.querySelector('.kg-canvas-wrap canvas'); return c ? { width:c.width, height:c.height, painted:c.toDataURL('image/png').length>5000, stats:document.querySelector('.kg-toolbar .hint')?.textContent } : null; })()`);
  const initialCounts = counts(initial?.stats);
  check("KG-UI-02 Canvas 渲染与统计", ready && initial?.painted && initialCounts?.[0] === full.nodes.length && initialCounts?.[2] === full.edges.length, JSON.stringify({ initial, api: full }));
  await shot("knowledge-graph-dark.png");

  const type = full.nodes[0].type;
  const typed = await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&types=${encodeURIComponent(type)}`);
  await evaluate(`document.querySelectorAll('.kg-filter input')[${nodeTypes.indexOf(type)}].click(); true`);
  await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${typed.nodes.length}/${typed.totalNodes} 个知识点')`);
  const typeCounts = counts(await hint());
  check("KG-UI-03 知识点类型过滤", typeCounts?.[0] === typed.nodes.length && typeCounts?.[2] === typed.edges.length, JSON.stringify({ type, typeCounts, typed }));
  await evaluate(`document.querySelectorAll('.kg-filter input')[${nodeTypes.indexOf(type)}].click(); true`);
  await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${full.nodes.length}/${full.totalNodes} 个知识点')`);

  const relationType = full.edges[0].type;
  const related = await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&relationTypes=${encodeURIComponent(relationType)}`);
  await evaluate(`document.querySelectorAll('.kg-legend input')[${relationTypes.indexOf(relationType)}].click(); true`);
  await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${related.edges.length}/${related.totalEdges} 条关系')`);
  const relationCounts = counts(await hint());
  check("KG-UI-04 关系类型过滤", relationCounts?.[0] === related.nodes.length && relationCounts?.[2] === related.edges.length, JSON.stringify({ relationType, relationCounts, related }));
  await evaluate(`document.querySelectorAll('.kg-legend input')[${relationTypes.indexOf(relationType)}].click(); true`);
  await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${full.edges.length}/${full.totalEdges} 条关系')`);

  const rect = await evaluate(`(() => { const r=document.querySelector('.kg-canvas-wrap').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()`);
  const point = await evaluate(`(() => {
    const nodes=${JSON.stringify(full.nodes)};
    const hash=(value)=>{let h=2166136261;for(let i=0;i<value.length;i++)h=Math.imul(h^value.charCodeAt(i),16777619);return h>>>0;};
    const groups=[0,1,2,3].map(ring=>nodes.filter(n=>Math.min(3,Math.floor(Math.log2(Math.max(1,n.pageCount))))===ring));
    const node=nodes[0], ring=groups.findIndex(group=>group.includes(node)), index=groups[ring].indexOf(node);
    const radius=Math.max(260,nodes.length*2.3), r=radius*(ring+1)/4;
    const angle=(index/Math.max(1,groups[ring].length))*Math.PI*2-Math.PI/2+((hash(node.id)%100)/100-0.5)*0.12;
    const rect=document.querySelector('.kg-canvas-wrap').getBoundingClientRect();
    return {x:rect.left+rect.width/2+Math.cos(angle)*r,y:rect.top+rect.height/2+Math.sin(angle)*r};
  })()`);
  await click(point.x, point.y);
  const detailReady = await waitFor(`document.querySelector('.kg-detail h2')?.textContent === ${JSON.stringify(full.nodes[0].name)} && document.querySelectorAll('.kg-evidence').length > 0`);
  const detail = await evaluate(`(() => ({title:document.querySelector('.kg-detail h2')?.textContent,evidence:[...document.querySelectorAll('.kg-evidence p')].map(e=>e.textContent),relations:document.querySelectorAll('.kg-relation').length}))()`);
  const nodeDetail = await getApi(`/knowledge/nodes/${full.nodes[0].id}`);
  const evidenceOk = detail.evidence.length === nodeDetail.evidence.length && detail.evidence.every((quote, index) => quote === nodeDetail.evidence[index].quote);
  check("KG-UI-05 节点详情与原文证据", detailReady && evidenceOk, JSON.stringify({ detail, apiEvidence: nodeDetail.evidence.length }));
  await shot("knowledge-graph-detail.png");

  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.left + 2, y: rect.top + 2 });
  await sleep(150);
  const canvasBefore = await evaluate("document.querySelector('.kg-canvas-wrap canvas').toDataURL()");
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, deltaX: 0, deltaY: -300 });
  await sleep(250);
  const zoomed = await evaluate("document.querySelector('.kg-canvas-wrap canvas').toDataURL()") !== canvasBefore;
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.left + 2, y: rect.top + 2 });
  await evaluate("document.querySelector('.kg-canvas-wrap canvas').dispatchEvent(new MouseEvent('dblclick',{bubbles:true})); true");
  await sleep(250);
  const reset = await evaluate("document.querySelector('.kg-canvas-wrap canvas').toDataURL()") === canvasBefore;
  check("KG-UI-06 滚轮缩放与双击复位", zoomed && reset, `zoomed=${zoomed} reset=${reset}`);

  await evaluate("document.querySelector('[aria-label^=\"切换到\"]').click(); true");
  const lightReady = await waitFor("document.documentElement.dataset.theme === 'light'");
  await waitFor(`(() => { const c=document.querySelector('.kg-canvas-wrap canvas'); const d=c.getContext('2d').getImageData(2,2,1,1).data; return d[0]>235 && d[1]>235 && d[2]>235; })()`);
  const lightPixel = await evaluate(`(() => { const c=document.querySelector('.kg-canvas-wrap canvas'); const d=c.getContext('2d').getImageData(2,2,1,1).data; return [...d]; })()`);
  check("KG-UI-07 浅色主题", lightReady && lightPixel[0] > 235 && lightPixel[1] > 235 && lightPixel[2] > 235, JSON.stringify(lightPixel));
  await shot("knowledge-graph-light.png");

  await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 1, mobile: true });
  const mobileReady = await waitFor("document.documentElement.dataset.khViewport === 'mobile'");
  const mobile = await evaluate(`(() => { const d=document.querySelector('.kg-detail')?.getBoundingClientRect(); const legend=document.querySelector('.kg-legend-body') || document.querySelector('.kg-legend'); const toggle=document.querySelector('.kg-legend-toggle'); return {detail:d&&{left:d.left,right:d.right,top:d.top,bottom:d.bottom},toggle:!!toggle,legend:legend&&{left:legend.getBoundingClientRect().left,right:legend.getBoundingClientRect().right},width:innerWidth,height:innerHeight}; })()`);
  check("KG-UI-08 移动端详情不溢出", mobileReady && mobile.detail && mobile.detail.left >= 0 && mobile.detail.right <= mobile.width + 1 && mobile.detail.top >= 0 && mobile.detail.bottom <= mobile.height + 1 && mobile.toggle, JSON.stringify(mobile));
  await shot("knowledge-graph-mobile.png");

  check("KG-UI-09 无失败请求", badRequests.length === 0, JSON.stringify(badRequests));
  check("KG-UI-10 无控制台错误", consoleErrors.length === 0, JSON.stringify(consoleErrors));
} catch (error) {
  check("KG-UI-EXEC", false, String(error));
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
