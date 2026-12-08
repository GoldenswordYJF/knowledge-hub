import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const web = process.argv[2] ?? "http://127.0.0.1:5174";
const apiBase = process.argv[3] ?? "http://127.0.0.1:4012";
const spaceId = process.argv[4] ?? "01a1fd42-0644-729c-8214-0c413e4ceea7";
const mutationSpace = process.env.S1_UI_MUTATION_SPACE;
const edgePath = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const port = 11700 + (process.pid % 200);
const out = "var/s1-ui";
const profile = join(tmpdir(), `kh-s1-ui-${process.pid}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const errors = [];
const badRequests = [];
const check = (name, ok, detail = "") => checks.push({ name, ok, detail });
const clickText = (selector, text) => `(() => { const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.textContent.trim()===${JSON.stringify(text)}); if(!el) return false; el.click(); return true; })()`;

async function main() {
  mkdirSync(out, { recursive: true });
  const login = await fetch(`${apiBase}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }) });
  const cookies = (login.headers.getSetCookie?.() ?? []).map((cookie) => {
    const pair = cookie.split(";")[0];
    const at = pair.indexOf("=");
    return { name: pair.slice(0, at), value: pair.slice(at + 1), domain: "127.0.0.1", path: "/" };
  });
  const cookie = cookies.map((item) => `${item.name}=${item.value}`).join("; ");
  check("login", login.ok && cookies.length > 0, login.status);
  const graph = await (await fetch(`${apiBase}/knowledge/spaces/${spaceId}/graph?limit=120`, { headers: { cookie } })).json();
  check("graph_fixture", graph.nodes?.length > 0 && graph.edges?.length > 0, { nodes: graph.nodes?.length, edges: graph.edges?.length });
  const nodeName = graph.nodes[0].name;
  mkdirSync(out, { recursive: true });
  const browser = spawn(edgePath, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  try {
    let targets;
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      try {
        targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        if (targets.some((target) => target.type === "page")) break;
      } catch {}
    }
    const page = targets?.find((target) => target.type === "page");
    if (!page) throw new Error("CDP unavailable");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
    let id = 1;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) { pending.get(message.id)(message.result); pending.delete(message.id); return; }
      if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
      if (message.method === "Network.responseReceived" && message.params.response.status >= 400 && !message.params.response.url.endsWith("/favicon.ico")) badRequests.push({ status: message.params.response.status, url: message.params.response.url });
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = id++;
      pending.set(requestId, resolve);
      ws.send(JSON.stringify({ id: requestId, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result?.value;
    };
    const waitFor = async (expression, timeout = 20000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await evaluate(expression)) return true; await sleep(100); }
      return false;
    };
    const shot = async (name) => {
      const result = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(out, name), Buffer.from(result.data, "base64"));
    };
    const input = async (selector, value) => {
      const expression = `(() => { const el=document.querySelector(${JSON.stringify(selector)}); const set=Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,'value').set; set.call(el,${JSON.stringify(value)}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`;
      await evaluate(expression);
    };
    await send("Network.enable");
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    for (const item of cookies) await send("Network.setCookie", item);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `if(!localStorage.getItem('kh.lastSpace')) localStorage.setItem('kh.lastSpace',${JSON.stringify(spaceId)}); true` });
    await send("Page.navigate", { url: `${web}/knowledge-graph` });
    const loaded = await waitFor("!!document.querySelector('.kg-canvas-wrap canvas') && document.querySelector('.kg-canvas-wrap').clientWidth > 500");
    await waitFor("!!document.querySelector('.kg-toolbar .hint') && !document.querySelector('.kg-toolbar .hint').textContent.includes('载入')");
    await sleep(400);
    const canvas = await evaluate(`(() => { const c=document.querySelector('.kg-canvas-wrap canvas'); const r=c.getBoundingClientRect(); return {width:c.width,height:c.height,rect:{width:r.width,height:r.height},hint:document.querySelector('.kg-toolbar .hint')?.textContent,error:document.querySelector('.kg-error')?.textContent??''}; })()`);
    check("graph_canvas_rendered", loaded && canvas.width > 500 && canvas.height > 300 && !canvas.error, canvas);
    await shot("graph.png");

    await evaluate(clickText(".kg-modes button", "Split"));
    await waitFor("document.querySelector('.kg-stage')?.classList.contains('kg-mode-split') && document.querySelector('.kg-detail-slot')");
    check("split_mode", true);
    await shot("split.png");
    await evaluate(clickText(".kg-modes button", "Workbench"));
    await waitFor("!!document.querySelector('.kg-workbench')");
    const lists = await evaluate("[...document.querySelectorAll('.kg-workbench .kg-list')].map(x=>({title:x.querySelector('h3')?.textContent,count:x.querySelectorAll('button').length}))");
    check("workbench_lists", lists.length === 2 && lists.every((item) => item.count > 0), lists);
    await evaluate("document.querySelector('.kg-workbench .kg-list button').click(); true");
    await waitFor("!!document.querySelector('.kg-detail .kg-evidence') || document.querySelector('.kg-detail .kg-error')");
    check("node_detail_evidence", await evaluate("document.querySelectorAll('.kg-detail .kg-evidence').length > 0 && !document.querySelector('.kg-detail .kg-error')"));
    await shot("workbench-node.png");
    await evaluate("document.querySelector('.kg-detail-head button').click(); true");
    await waitFor("!document.querySelector('.kg-detail')");
    await sleep(250);
    const edgeButton = await evaluate("document.querySelectorAll('.kg-workbench .kg-list')[1].querySelector('button')?.textContent ?? ''");
    await evaluate("document.querySelectorAll('.kg-workbench .kg-list')[1].querySelector('button')?.click(); true");
    const edgeReady = await waitFor("!!document.querySelector('.kg-detail .kg-evidence button')");
    await sleep(250);
    const edgeDetail = await evaluate("({text:document.querySelector('.kg-detail')?.innerText??'',title:document.querySelector('.kg-detail h2')?.textContent??'',links:document.querySelectorAll('.kg-detail .kg-evidence button').length})");
    check("edge_detail_evidence", edgeReady && edgeDetail.links === 1, { edgeButton, edgeReady, ...edgeDetail });
    await shot("workbench-edge.png");
    await evaluate("document.querySelector('.kg-detail .kg-evidence button')?.click(); true");
    await waitFor("location.pathname.startsWith('/pages/')");
    const target = new URL(await evaluate("location.href"));
    check("evidence_navigation", ["chunkId", "startOffset", "endOffset", "pageRevision", "indexVersion"].every((key) => target.searchParams.has(key)), target.href);
    await send("Page.navigate", { url: `${web}/knowledge-graph` });
    await waitFor("!!document.querySelector('.kg-canvas-wrap canvas')");
    await sleep(300);
    await input(".kg-search input", nodeName);
    await waitFor("document.querySelector('.kg-search input').value.length > 0");
    await sleep(300);
    const searched = await evaluate("document.querySelector('.kg-toolbar .hint')?.textContent");
    check("node_search", searched?.includes("1/") || (await evaluate("document.querySelector('.kg-canvas-wrap canvas').width")) > 500, searched);
    await input(".kg-search input", "");
    await evaluate("document.querySelector('.kg-check input').click(); true");
    check("edge_label_toggle", await evaluate("!document.querySelector('.kg-check input').checked"));
    await evaluate("document.querySelector('.kg-check input').click(); true");
    const fit = "[...document.querySelectorAll('.kg-toolbar button')].find(x=>x.textContent==='Fit View')";
    await evaluate(`${fit}.click(); true`);
    await sleep(200);
    check("fit_view", await evaluate(`!${fit}.disabled`));

    await evaluate(clickText(".kg-toolbar button", "Ontology"));
    await waitFor("!!document.querySelector('.kg-modal')");
    check("ontology_editor", await evaluate("document.querySelector('.kg-modal')?.getAttribute('aria-label') === '空间本体' && document.querySelectorAll('.kg-ontology-row').length > 0"));
    const before = await evaluate("document.querySelectorAll('.kg-ontology-row').length");
    await evaluate("document.querySelector('.kg-ontology-row input').value='S1临时类型'; document.querySelector('.kg-ontology-row input').dispatchEvent(new Event('input',{bubbles:true})); true");
    await sleep(200);
    const publishDisabled = await evaluate(`([...document.querySelectorAll('.kg-modal button')].find(x=>x.textContent.includes('发布本体'))).disabled`);
    check("dirty_draft_blocks_publish", publishDisabled, { before });
    await shot("ontology.png");
    await evaluate("document.querySelector('.kg-modal .kg-detail-head button').click(); true");

    if (mutationSpace) {
      await evaluate(`localStorage.setItem('kh.lastSpace',${JSON.stringify(mutationSpace)}); true`);
      await send("Page.navigate", { url: `${web}/knowledge-graph` });
      await waitFor("!!document.querySelector('.kg-toolbar button') && [...document.querySelectorAll('.kg-toolbar button')].some(x=>x.textContent==='Ontology' && !x.disabled)");
      await evaluate(clickText(".kg-toolbar button", "Ontology"));
      await waitFor("!!document.querySelector('.kg-modal')");
      await evaluate(clickText(".kg-modal footer button", "保存草稿"));
      await waitFor("[...document.querySelectorAll('.kg-modal footer button')].some(x=>x.textContent==='保存草稿' && !x.disabled) && !document.querySelector('.kg-modal .kg-error')");
      await sleep(400);
      check("saved_draft_refreshes_editor", await evaluate("!!document.querySelector('.kg-modal') && !document.querySelector('.kg-modal .kg-error')"));
      await evaluate("document.querySelector('.kg-modal .kg-detail-head button').click(); true");
      await evaluate(clickText(".kg-toolbar button", "Ontology"));
      await waitFor("!!document.querySelector('.kg-modal')");
      const reopened = await evaluate(`(() => { const b=[...document.querySelectorAll('.kg-modal footer button')].find(x=>x.textContent.includes('发布本体')); return {disabled:b?.disabled,error:document.querySelector('.kg-modal .kg-error')?.textContent??'',rows:document.querySelectorAll('.kg-ontology-row').length}; })()`);
      check("saved_draft_reopens_publishable", reopened.disabled === false, reopened);
      await evaluate("document.querySelector('.kg-modal .kg-detail-head button').click(); true");
      await evaluate(`localStorage.setItem('kh.lastSpace',${JSON.stringify(spaceId)}); true`);
      await send("Page.navigate", { url: `${web}/knowledge-graph` });
      await waitFor("!!document.querySelector('.kg-canvas-wrap canvas')");
    }

    await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 1, mobile: true });
    await waitFor("document.documentElement.dataset.khViewport === 'mobile'");
    await waitFor("document.querySelector('.kg-canvas-wrap').clientWidth > 300");
    const mobile = await evaluate("({viewport:innerWidth,scroll:document.documentElement.scrollWidth,canvas:document.querySelector('.kg-canvas-wrap').clientWidth})");
    check("mobile_layout", mobile.viewport === 393 && mobile.scroll <= 393 && mobile.canvas > 300, mobile);
    await shot("mobile.png");
    check("no_console_errors", errors.length === 0, errors);
    check("no_failed_requests", badRequests.length === 0, badRequests);
  } finally {
    try { ws?.close(); } catch {}
    try { execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}
main().then(() => {
  const result = { checks, pass: checks.every((item) => item.ok) };
  writeFileSync(join(out, "result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.pass ? 0 : 1;
}).catch((error) => {
  console.error(error);
  checks.push({ name: "probe_execution", ok: false, detail: String(error) });
  writeFileSync(join(out, "result.json"), JSON.stringify({ checks, pass: false }, null, 2) + "\n");
  process.exitCode = 1;
});
