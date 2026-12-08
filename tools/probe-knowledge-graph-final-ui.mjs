import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkMarkdown } from "../packages/shared/dist/index.js";
import { radialNodeLayout, radialViewScale } from "../apps/web/src/KnowledgeGraph.utils.ts";

const web = process.argv[2] ?? "http://127.0.0.1:5173";
const apiBase = process.argv[3] ?? web;
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PORT = 11300 + (process.pid % 200);
const OUT = "var/graph-ui-final";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sqlText = (value) => `'${value.replaceAll("'", "''")}'`;
const hash = (value) => value;
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
  ok ? pass++ : fail++;
};
const runSql = (sql) => execFileSync("wsl.exe", ["-d", "ubuntu-fpga", "--", "docker", "exec", "-i", "kh-pg", "psql", "-U", "kh", "-d", "kh", "-v", "ON_ERROR_STOP=1"], { input: sql, stdio: ["pipe", "ignore", "pipe"] });

const spaceId = randomUUID();
const pageId = randomUUID();
const imagePageId = randomUUID();
const imageMarkdown = `![Diagram](${web}/?image=1)\n\n![Diagram](${web}/?image=2)`;
const imageQuote = `![Diagram](${web}/?image=2)`;
const imageOffset = imageMarkdown.lastIndexOf(imageQuote);
const chunkId = randomUUID();
const repeatChunkId = randomUUID();
const run1 = randomUUID();
const run2 = randomUUID();
const run3 = randomUUID();
const nodeIds = Array.from({ length: 125 }, () => randomUUID());
const baseEvidenceIds = Array.from({ length: 125 }, () => randomUUID());
const extraEvidenceIds = Array.from({ length: 54 }, () => randomUUID());
const run2EvidenceIds = Array.from({ length: 55 }, () => randomUUID());
const relationIds = Array.from({ length: 601 }, () => randomUUID());
const relationEvidenceIds = Array.from({ length: 601 }, () => randomUUID());
const lines = [
  "# KG Final UI Fixture",
  "",
  "Bold-0: **Node-0** bold evidence.",
  "Link-0: [Node-0](./node-0) link evidence.",
  "",
  "| Node-0 | Node-1 |",
  "| --- | --- |",
  "| **Node-0** | Node-1 | Table-0 |",
  "",
  ...Array.from({ length: 55 }, (_, i) => `Bold-${i}: **Node-0** version-two-${i}.`),
  "",
  ...nodeIds.slice(1).map((_, i) => `Description-${i + 1}: Node-${i + 1} description.`),
  "",
  ...Array.from({ length: 601 }, (_, i) => `Relation-${i}: Node-0 uses Node-${(i % 124) + 1} condition-${i}.`),
  "",
  "Repeat-First: **Node-0** same chunk text.",
  "",
  "Repeat-Second: **Node-0** same chunk text.",
];
const markdown = lines.join("\n");
const repeatText = "Repeat-Second: **Node-0** same chunk text.";
const rebuiltChunks = chunkMarkdown(markdown, { pageTitle: "KG Final UI Probe" });
const repeatOrdinal = rebuiltChunks.findIndex((chunk) => chunk.text === repeatText);
const repeatLocalOffset = repeatText.indexOf("**Node-0**");
const repeatAnchor = JSON.stringify({ startLine: lines.length, endLine: lines.length });
if (repeatOrdinal < 0) throw new Error("重复证据 chunk 夹具生成失败");
const lineOffset = (line) => lines.slice(0, line).reduce((sum, item) => sum + item.length + 1, 0);
const find = (text, from = 0) => {
  const start = markdown.indexOf(text, from);
  if (start < 0) throw new Error(`fixture text missing: ${text}`);
  return { quote: text, startOffset: start, endOffset: start + text.length };
};
const special = [find("**Node-0**"), find("[Node-0](./node-0)"), find("| **Node-0** | Node-1 | Table-0 |")];
const relationTargets = Array.from({ length: 601 }, (_, i) => find(`Relation-${i}: Node-0 uses Node-${(i % 124) + 1} condition-${i}.`));
const plainNode0 = Array.from({ length: 52 }, (_, i) => find("Node-0", relationTargets[i].startOffset));
const node0Targets = [...special, ...plainNode0];
const boldNode0 = Array.from({ length: 55 }, (_, i) => find("**Node-0**", lineOffset(9 + i)));
const anchor = JSON.stringify({ startLine: 1, endLine: lines.length });
const content = JSON.stringify({ schema: "markdown-v1", markdown });
const nodeValues = nodeIds.map((id, i) => `(${sqlText(id)},${sqlText(spaceId)},${sqlText(i === 0 ? "entity" : i % 2 ? "concept" : "entity")},${sqlText(`Node-${i}`)},${sqlText(`node-${i}`)},'型号',${sqlText(`Node-${i} 说明`)},${sqlText(run1)})`).join(",\n");
const baseEvidenceValues = nodeIds.map((id, i) => {
  const target = i === 0 ? node0Targets[0] : find(`Node-${i}`);
  return `(${sqlText(baseEvidenceIds[i])},${sqlText(run1)},${sqlText(id)},${sqlText(pageId)},${sqlText(chunkId)},1,1,encode(sha256(convert_to(${sqlText(content)}::text,'UTF8')),'hex'),${sqlText(target.quote)},encode(sha256(convert_to(${sqlText(target.quote)},'UTF8')),'hex'),${target.startOffset},${target.endOffset},${sqlText(anchor)}::jsonb,0.95)`;
}).join(",\n");
const extraEvidenceValues = extraEvidenceIds.map((id, i) => {
  const target = node0Targets[i + 1];
  return `(${sqlText(id)},${sqlText(run1)},${sqlText(nodeIds[0])},${sqlText(pageId)},${sqlText(chunkId)},1,1,encode(sha256(convert_to(${sqlText(content)}::text,'UTF8')),'hex'),${sqlText(target.quote)},encode(sha256(convert_to(${sqlText(target.quote)},'UTF8')),'hex'),${target.startOffset},${target.endOffset},${sqlText(anchor)}::jsonb,0.95)`;
}).join(",\n");
const run2EvidenceValues = run2EvidenceIds.map((id, i) => {
  if (i === run2EvidenceIds.length - 1) return `(${sqlText(id)},${sqlText(run2)},${sqlText(nodeIds[0])},${sqlText(pageId)},${sqlText(repeatChunkId)},1,1,encode(sha256(convert_to(${sqlText(content)}::text,'UTF8')),'hex'),${sqlText("**Node-0**")},encode(sha256(convert_to(${sqlText("**Node-0**")},'UTF8')),'hex'),${repeatLocalOffset},${repeatLocalOffset + 8},${sqlText(repeatAnchor)}::jsonb,0.95)`;
  const target = boldNode0[i];
  return `(${sqlText(id)},${sqlText(run2)},${sqlText(nodeIds[0])},${sqlText(pageId)},${sqlText(chunkId)},1,1,encode(sha256(convert_to(${sqlText(content)}::text,'UTF8')),'hex'),${sqlText(target.quote)},encode(sha256(convert_to(${sqlText(target.quote)},'UTF8')),'hex'),${target.startOffset},${target.endOffset},${sqlText(anchor)}::jsonb,0.95)`;
}).join(",\n");
const relationValues = relationIds.map((id, i) => `(${sqlText(id)},${sqlText(run1)},${sqlText(spaceId)},${sqlText(nodeIds[0])},${sqlText(nodeIds[(i % 124) + 1])},'uses',encode(sha256(convert_to(${sqlText(`kg-final-relation-${i}`)},'UTF8')),'hex'),0.9,NULL,NULL,${sqlText(`condition-${i}`)})`).join(",\n");
const relationEvidenceValues = relationIds.map((id, i) => {
  const target = relationTargets[i];
  return `(${sqlText(relationEvidenceIds[i])},${sqlText(id)},${sqlText(baseEvidenceIds[0])},${sqlText(baseEvidenceIds[(i % 124) + 1])},${sqlText(target.quote)},encode(sha256(convert_to(${sqlText(target.quote)},'UTF8')),'hex'),${target.startOffset},${target.endOffset})`;
}).join(",\n");

let seeded = false;
const badRequests = [];
const consoleErrors = [];
const graphNetwork = [];
const pageFrames = [];
try {
  runSql(`BEGIN;
INSERT INTO spaces (id,name,slug,owner_id) SELECT ${sqlText(spaceId)},'KG Final UI Probe','kg-final-ui-${spaceId}',id FROM users WHERE email='admin@kh.local';
INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by,revision,index_version,indexed_revision,indexed_content_hash)
SELECT ${sqlText(pageId)},${sqlText(spaceId)},'note','KG Final UI Probe',${sqlText(content)}::jsonb,id,id,1,1,1,encode(sha256(convert_to(${sqlText(content)}::text,'UTF8')),'hex') FROM users WHERE email='admin@kh.local';
INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by,revision,index_version,indexed_revision,indexed_content_hash)
SELECT ${sqlText(imagePageId)},${sqlText(spaceId)},'note','KG Image Evidence Probe',${sqlText(JSON.stringify({ schema: "markdown-v1", markdown: imageMarkdown }))}::jsonb,id,id,1,1,1,encode(sha256(convert_to(${sqlText(JSON.stringify({ schema: "markdown-v1", markdown: imageMarkdown }))}::text,'UTF8')),'hex') FROM users WHERE email='admin@kh.local';
INSERT INTO chunks (id,page_id,ordinal,index_version,title,text,token_count,anchor) VALUES (${sqlText(chunkId)},${sqlText(pageId)},0,1,'KG Final UI Probe',${sqlText(markdown)},2000,${sqlText(anchor)}::jsonb), (${sqlText(repeatChunkId)},${sqlText(pageId)},${repeatOrdinal},1,'KG Final UI Probe',${sqlText(repeatText)},20,${sqlText(repeatAnchor)}::jsonb);
INSERT INTO knowledge_graph_runs (id,space_id,status,trigger,base_generation,extractor_version,prompt_version,schema_version,created_at) VALUES
 (${sqlText(run1)},${sqlText(spaceId)},'published','manual',0,'probe','probe','probe',now()-interval '2 hours'),
 (${sqlText(run2)},${sqlText(spaceId)},'published','manual',0,'probe','probe','probe',now()-interval '1 hour'),
 (${sqlText(run3)},${sqlText(spaceId)},'failed','manual',0,'probe','probe','probe',now());
INSERT INTO knowledge_graph_publications (space_id,active_run_id) VALUES (${sqlText(spaceId)},${sqlText(run1)});
INSERT INTO knowledge_nodes (id,space_id,type,name,normalized_name,sense,description,created_in_run_id) VALUES ${nodeValues};
INSERT INTO knowledge_evidence (id,run_id,node_id,page_id,chunk_id,page_revision,index_version,content_hash,quote,quote_hash,start_offset,end_offset,anchor,confidence) VALUES ${baseEvidenceValues},${extraEvidenceValues},${run2EvidenceValues};
INSERT INTO knowledge_relations (id,run_id,space_id,src_node_id,dst_node_id,type,relation_key,confidence,value,unit,condition) VALUES ${relationValues};
INSERT INTO knowledge_relation_evidence (id,relation_id,src_evidence_id,dst_evidence_id,quote,quote_hash,start_offset,end_offset) VALUES ${relationEvidenceValues};
COMMIT;`);
  seeded = true;

  const login = await fetch(`${apiBase}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }) });
  const cookies = (login.headers.getSetCookie?.() ?? []).map((cookie) => {
    const pair = cookie.split(";")[0];
    const index = pair.indexOf("=");
    return { name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/" };
  });
  const cookie = cookies.map((item) => `${item.name}=${item.value}`).join("; ");
  check("KG-FINAL-UI-01 夹具与管理员登录", login.ok && cookies.length > 0 && seeded, `login=${login.status} cookies=${cookies.length}`);
  const getApi = async (path) => {
    const response = await fetch(`${apiBase}${path}`, { headers: { cookie } });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response.json();
  };
  const nodeDetail = await getApi(`/knowledge/nodes/${nodeIds[0]}?limit=200&expectedRunId=${run1}`);
  check("KG-FINAL-UI-02 55 条节点证据 API 基线", nodeDetail.evidence.length === 55, `evidence=${nodeDetail.evidence.length}`);

  const profile = join(tmpdir(), `kh-kg-final-${process.pid}`);
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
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
    await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
    let id = 1;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) { pending.get(message.id)(message.result); pending.delete(message.id); return; }
      if (message.method === "Network.requestWillBeSent" && /\/knowledge\/spaces\/[^/]+\/(graph|relations)\?/.test(message.params.request.url)) graphNetwork.push({ event: "request", requestId: message.params.requestId, url: message.params.request.url });
      if (message.method === "Network.responseReceived") {
        if (message.params.response.status >= 400) badRequests.push({ status: message.params.response.status, url: message.params.response.url });
        if (/\/knowledge\/spaces\/[^/]+\/(graph|relations)\?/.test(message.params.response.url)) graphNetwork.push({ event: "response", requestId: message.params.requestId, status: message.params.response.status, url: message.params.response.url });
      }
      if (message.method === "Page.frameNavigated" && message.params.frame.parentId === undefined) pageFrames.push(message.params.frame.url);
      if (message.method === "Runtime.exceptionThrown") consoleErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
    });
    const send = (method, params = {}) => new Promise((resolve) => { const requestId = id++; pending.set(requestId, resolve); ws.send(JSON.stringify({ id: requestId, method, params })); });
    const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
    const waitFor = async (expression, timeout = 20000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await evaluate(expression)) return true; await sleep(100); }
      return false;
    };
    const hint = () => evaluate("document.querySelector('.kg-toolbar .hint')?.textContent ?? ''");
    const counts = (text) => {
      const match = /(\d+)\/(\d+) 个知识点 · (\d+)\/(\d+) 条关系/.exec(text ?? "");
      return match ? match.slice(1).map(Number) : null;
    };
    const click = async (x, y) => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    const shot = async (name) => {
      const result = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(OUT, name), Buffer.from(result.data, "base64"));
    };
    const nodePoint = async (nodes, targetId, fixed = []) => {
      const layout = radialNodeLayout(nodes, fixed);
      const rect = await evaluate("(() => { const r=document.querySelector('.kg-canvas-wrap').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()");
      const scale = radialViewScale(layout, rect.width, rect.height);
      const target = layout.get(targetId);
      return { x: rect.left + rect.width / 2 + target.x * scale, y: rect.top + rect.height / 2 + target.y * scale };
    };
    const clickNode = async (nodes) => {
      const point = await nodePoint(nodes, nodeIds[0]);
      await click(point.x, point.y);
      return point;
    };
    const layoutMetrics = (nodes) => {
      const points = [...radialNodeLayout(nodes).values()];
      let minimum = Infinity;
      for (let i = 0; i < points.length; i++) for (let j = i + 1; j < points.length; j++) minimum = Math.min(minimum, Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y));
      return { minimum, count: points.length };
    };

    await send("Network.enable");
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    for (const item of cookies) await send("Network.setCookie", item);
    mkdirSync(OUT, { recursive: true });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      const original=window.fetch.bind(window);
      window.__kgSwitch=true; window.__kgDelayConcept=false; window.__kgGraphLog=JSON.parse(sessionStorage.getItem('__kgProbeGraphLog')??'[]'); window.__kgRafCount=0;
      const graphLog=window.__kgGraphLog;
      const remember=()=>sessionStorage.setItem('__kgProbeGraphLog',JSON.stringify(graphLog));
      window.__kgRememberGraphLog=remember;
      const raf=window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame=(callback)=>raf((time)=>{window.__kgRafCount++;callback(time);});
      window.fetch=async (...args)=>{
        const url=args[0] instanceof Request ? args[0].url : String(args[0]);
        const isStatus=url.includes('/knowledge/spaces/${spaceId}/status');
        const isPage=url.includes('/pages/${imagePageId}');
        const isGraph=url.includes('/knowledge/spaces/${spaceId}/graph?');
        const isRelations=url.includes('/knowledge/spaces/${spaceId}/relations?');
        const delay=isGraph && window.__kgDelayConcept && url.includes('types=concept') ? 900 : 0;
        const pageDelay=isPage && window.__kgDelayPage ? 900 : 0;
        const started=Date.now();
        if(isGraph || isRelations) window.__kgGraphLog.push({url,started,finished:0});
        const response=await original(...args);
        if(delay) await new Promise(resolve=>setTimeout(resolve,delay));
        if(pageDelay) await new Promise(resolve=>setTimeout(resolve,pageDelay));
        if(isGraph || isRelations){
          const entry=window.__kgGraphLog.find(x=>x.url===url&&x.started===started);if(entry)entry.finished=Date.now();
          if(response.ok){
            const body=await response.clone().json();
            if(entry){entry.runId=body.runId;entry.items=body.items?.length;entry.nextCursor=!!body.nextCursor;entry.edges=body.edges?.length;entry.totalNodes=body.totalNodes;entry.totalEdges=body.totalEdges;entry.edgesTruncated=body.edgesTruncated;if(isRelations)entry.keys=(body.items??[]).map(x=>x.key);}
          }
          remember();
        }
        if(isStatus){
          const data=await response.clone().json();
          if(!window.__kgSwitch) data.running={status:'queued'};
          return new Response(JSON.stringify(data),{status:response.status,headers:response.headers});
        }
        return response;
      };
    })();` });
    await send("Page.navigate", { url: web });
    await evaluate(`localStorage.setItem('kh.lastSpace', ${JSON.stringify(spaceId)}); localStorage.setItem('kh.theme','dark'); true`);
    await send("Page.navigate", { url: `${web}/knowledge-graph` });
    await waitFor("!!document.querySelector('.kg-canvas-wrap canvas') && document.querySelector('.kg-toolbar select')?.value !== ''");
    await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('120/125 个知识点')");
    const initial = counts(await hint());
    check("KG-FINAL-UI-03 首屏 120 节点与 600 边上限", initial?.[0] === 120 && initial[1] === 125 && initial[2] <= 600 && initial[3] === 601, JSON.stringify(initial));
    const initialNodes = (await getApi(`/knowledge/spaces/${spaceId}/graph?limit=120`)).nodes;
    const initialLayout = layoutMetrics(initialNodes);
    check("KG-FINAL-UI-19 同页节点首屏布局无重叠", initialLayout.count === 120 && initialLayout.minimum >= 43, JSON.stringify(initialLayout));
    await shot("knowledge-graph-125-nodes.png");

    await evaluate("document.querySelector('.kg-canvas-wrap canvas').focus(); true");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    const keyboardName = await evaluate("document.querySelector('.kg-canvas-wrap canvas').getAttribute('aria-label')");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await waitFor("!!document.querySelector('.kg-detail h2')");
    const keyboardOpened = await evaluate("document.querySelector('.kg-detail h2')?.textContent");
    check("KG-FINAL-UI-22 画布方向键选择并可回车打开", !!keyboardName?.includes("当前节点") && keyboardOpened === keyboardName.split("当前节点：")[1]?.split("。")[0], JSON.stringify({ keyboardName, keyboardOpened }));
    await evaluate("document.querySelector('.kg-detail-head button').click(); true");
    await waitFor("!document.querySelector('.kg-detail')");
    await sleep(500);
    const rafBefore = await evaluate("window.__kgRafCount ?? 0");
    await sleep(500);
    const rafAfter = await evaluate("window.__kgRafCount ?? 0");
    check("KG-FINAL-UI-23 减少动态效果模式静止后停止重绘", rafAfter === rafBefore, JSON.stringify({ rafBefore, rafAfter }));
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    const motionStart = await evaluate("window.__kgRafCount ?? 0");
    await waitFor(`(window.__kgRafCount ?? 0) > ${motionStart}`);
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await sleep(250);
    const reducedStart = await evaluate("window.__kgRafCount ?? 0");
    await sleep(400);
    const reducedEnd = await evaluate("window.__kgRafCount ?? 0");
    await evaluate(`document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; true`);
    const themeStart = await evaluate("window.__kgRafCount ?? 0");
    await waitFor(`(window.__kgRafCount ?? 0) > ${themeStart}`);
    await sleep(250);
    const themeEnd = await evaluate("window.__kgRafCount ?? 0");
    await sleep(400);
    const themeStable = await evaluate("window.__kgRafCount ?? 0");
    check("KG-FINAL-UI-27 动态切换减弱动画与主题重绘", reducedEnd === reducedStart && themeStable === themeEnd, JSON.stringify({ reducedStart, reducedEnd, themeStart, themeEnd, themeStable }));

    await send("Emulation.setDeviceMetricsOverride", { width: 393, height: 852, deviceScaleFactor: 1, mobile: true });
    await waitFor("document.documentElement.dataset.khViewport === 'mobile'");
    const mobileClosed = await evaluate(`(() => { const p=document.querySelector('.kg-pagination').getBoundingClientRect(); const t=document.querySelector('.kg-legend-toggle').getBoundingClientRect(); return {p:{l:p.left,r:p.right,t:p.top,b:p.bottom},t:{l:t.left,r:t.right,t:t.top,b:t.bottom}}; })()`);
    await evaluate("document.querySelector('.kg-legend-toggle').click(); true");
    await waitFor("document.querySelector('.kg-legend')?.classList.contains('on')");
    const mobileOpen = await evaluate(`(() => { const p=document.querySelector('.kg-pagination').getBoundingClientRect(); const l=document.querySelector('.kg-legend').getBoundingClientRect(); return {p:{l:p.left,r:p.right,t:p.top,b:p.bottom},l:{l:l.left,r:l.right,t:l.top,b:l.bottom}}; })()`);
    const overlaps = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
    check("KG-FINAL-UI-04 手机分页与图例不重叠", !overlaps(mobileClosed.p, mobileClosed.t) && !overlaps(mobileOpen.p, mobileOpen.l), JSON.stringify({ mobileClosed, mobileOpen }));
    await shot("knowledge-graph-mobile-pagination.png");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });

    const beforeAppendPoint = await nodePoint(initialNodes, nodeIds[0]);
    await evaluate("[...document.querySelectorAll('.kg-pagination button')].find(x=>x.textContent.includes('加载更多知识点')).click(); true");
    await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('125/125 个知识点')");
    await waitFor("[...document.querySelectorAll('.kg-pagination button')].some(x=>x.textContent.includes('加载更多关系') && !x.disabled)");
    const relationRequestsBefore = await evaluate("window.__kgGraphLog.filter(x=>x.url.includes('/relations?')).length");
    await evaluate("[...document.querySelectorAll('.kg-pagination button')].find(x=>x.textContent.includes('加载更多关系')).click(); true");
    await waitFor(`window.__kgGraphLog.filter(x=>x.url.includes('/relations?')).length > ${relationRequestsBefore}`);
    await waitFor("window.__kgGraphLog.filter(x=>x.url.includes('/relations?')).length >= 2 && window.__kgGraphLog.filter(x=>x.url.includes('/relations?'))[1].finished > 0");
    const reachedAllRelations = await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('601/601 条关系')");
    await sleep(300);
    const paged = counts(await hint());
    const paginationDiagnostics = await evaluate("({log:window.__kgGraphLog,location:location.href,raf:window.__kgRafCount,error:document.querySelector('.kg-error')?.textContent??'',buttons:[...document.querySelectorAll('.kg-pagination button')].map(x=>({text:x.textContent,disabled:x.disabled}))})");
    check("KG-FINAL-UI-05 节点与关系分页完整去重", reachedAllRelations && paged?.[0] === 125 && paged?.[2] === 601, JSON.stringify({ paged, reachedAllRelations, ...paginationDiagnostics, graphNetwork, pageFrames, sessionLog: await evaluate("JSON.parse(sessionStorage.getItem('__kgProbeGraphLog')??'[]')"), log: paginationDiagnostics.log.filter((x) => x.url.includes('/relations?')).map(({ keys, ...entry }) => ({ ...entry, uniqueKeys: new Set(keys ?? []).size })) }));
    const allNodes = (await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200`)).nodes;
    const afterAppendPoint = await nodePoint(allNodes, nodeIds[0], [...radialNodeLayout(initialNodes).values()]);
    check("KG-FINAL-UI-24 同版本追加节点保持旧节点坐标", Math.hypot(afterAppendPoint.x - beforeAppendPoint.x, afterAppendPoint.y - beforeAppendPoint.y) < 0.01, JSON.stringify({ beforeAppendPoint, afterAppendPoint }));

    const pinStart = await nodePoint(initialNodes, nodeIds[0]);
    const pinRect = await evaluate("(() => { const r=document.querySelector('.kg-canvas-wrap').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()");
    const pinScale = radialViewScale(radialNodeLayout(initialNodes), pinRect.width, pinRect.height);
    const pinWorld = { x: (pinStart.x - pinRect.left - pinRect.width / 2) / pinScale + 36 / pinScale, y: (pinStart.y - pinRect.top - pinRect.height / 2) / pinScale + 24 / pinScale };
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pinStart.x, y: pinStart.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pinStart.x + 36, y: pinStart.y + 24, button: "left", buttons: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pinStart.x + 36, y: pinStart.y + 24, button: "left", clickCount: 1 });
    await evaluate("document.querySelectorAll('.kg-filter input')[1].click(); true");
    await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${nodeIds.filter((_, i) => i % 2 === 1).length}/${nodeIds.filter((_, i) => i % 2 === 1).length} 个知识点)`);
    const hiddenPinnedNodes = (await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&types=concept`)).nodes;
    const hiddenPinnedPoint = await nodePoint(hiddenPinnedNodes, nodeIds[1]);
    await click(hiddenPinnedPoint.x, hiddenPinnedPoint.y);
    await waitFor("document.querySelector('.kg-detail h2')?.textContent === 'Node-1'");
    check("KG-FINAL-UI-25b 隐藏固定点不污染筛选布局", true, JSON.stringify(hiddenPinnedPoint));
    await evaluate("document.querySelector('.kg-detail-head button').click(); true");
    await evaluate("document.querySelectorAll('.kg-filter input')[1].click(); true");
    await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('125/125 个知识点')");
    const pinRectAfter = await evaluate("(() => { const r=document.querySelector('.kg-canvas-wrap').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()");
    const pinScaleAfter = radialViewScale(radialNodeLayout(allNodes), pinRectAfter.width, pinRectAfter.height);
    const pinExpected = { x: pinRectAfter.left + pinRectAfter.width / 2 + pinWorld.x * pinScaleAfter, y: pinRectAfter.top + pinRectAfter.height / 2 + pinWorld.y * pinScaleAfter };
    await click(pinExpected.x, pinExpected.y);
    await waitFor("document.querySelector('.kg-detail h2')?.textContent === 'Node-0'");
    check("KG-FINAL-UI-25 拖动节点筛选隐藏再恢复后坐标保持", true, JSON.stringify({ pinWorld, pinExpected }));
    await evaluate("document.querySelector('.kg-detail-head button').click(); true");

    await evaluate("window.__kgDelayConcept=true; document.querySelectorAll('.kg-filter input')[0].click(); true");
    await waitFor("window.__kgGraphLog.some(x=>x.url.includes('types=concept') && !x.url.includes('concept%2Centity') && x.finished===0)");
    await evaluate("document.querySelectorAll('.kg-filter input')[1].click(); true");
    await waitFor("window.__kgGraphLog.some(x=>x.url.includes('types=concept%2Centity'))");
    await evaluate("document.querySelectorAll('.kg-filter input')[0].click(); true");
    await waitFor("window.__kgGraphLog.some(x=>x.url.includes('types=entity'))");
    await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${nodeIds.filter((_, i) => i === 0 || i % 2 === 0).length}/${nodeIds.filter((_, i) => i === 0 || i % 2 === 0).length} 个知识点')`);
    await sleep(1200);
    const race = await evaluate("({hint:document.querySelector('.kg-toolbar .hint')?.textContent,log:window.__kgGraphLog.slice(-4),error:document.querySelector('.kg-error')?.textContent??'',edgeLoading:[...document.querySelectorAll('.kg-pagination button')].some(x=>x.textContent.includes('加载更多关系')&&x.disabled)})");
    const entityCount = nodeIds.filter((_, i) => i === 0 || i % 2 === 0).length;
    check("KG-FINAL-UI-06 乱序旧筛选响应不污染新结果", race.hint?.includes(`${entityCount}/${entityCount} 个知识点`) && !race.error && !race.edgeLoading, JSON.stringify(race));
    const filteredLayout = await layoutMetrics((await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&types=entity`)).nodes);
    check("KG-FINAL-UI-20 类型筛选按子集重新布局", filteredLayout.count === entityCount && filteredLayout.minimum >= 43, JSON.stringify(filteredLayout));

    const entityNodes = (await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&types=entity`)).nodes;
    const detailRect = await evaluate("(() => { const r=document.querySelector('.kg-canvas-wrap').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()");
    const detailLayout = radialNodeLayout(entityNodes, [{ id: nodeIds[0], ...pinWorld }]);
    const detailScale = radialViewScale(detailLayout, detailRect.width, detailRect.height);
    await click(detailRect.left + detailRect.width / 2 + pinWorld.x * detailScale, detailRect.top + detailRect.height / 2 + pinWorld.y * detailScale);
    await waitFor("document.querySelector('.kg-detail h2')?.textContent === 'Node-0' && document.querySelectorAll('.kg-evidence').length === 50");
    await evaluate(`(() => { const s=[...document.querySelectorAll('.kg-detail section')].find(x=>x.querySelector('h3')?.textContent==='原文证据'); s.querySelector('.kg-detail-more').click(); return true; })()`);
    await waitFor("document.querySelectorAll('.kg-evidence').length === 55");
    for (let i = 0; i < 20; i++) {
      const count = await evaluate("document.querySelectorAll('.kg-relation').length");
      if (count === 601) break;
      const clicked = await evaluate(`(() => { const s=[...document.querySelectorAll('.kg-detail section')].find(x=>x.querySelector('h3')?.textContent==='关联关系'); const b=s.querySelector('.kg-detail-more'); if(b && !b.disabled){b.click();return true;} return false; })()`);
      if (!clicked) { await sleep(200); continue; }
      await sleep(180);
    }
    await sleep(300);
    const detail = await evaluate(`({evidence:[...document.querySelectorAll('.kg-evidence p')].map(x=>x.textContent),relations:[...document.querySelectorAll('.kg-relation p')].map(x=>x.textContent),open:!!document.querySelector('.kg-detail'),name:document.querySelector('.kg-detail h2')?.textContent??'',error:document.querySelector('.kg-detail .kg-error')?.textContent??'',log:window.__kgGraphLog.slice(-6)})`);
    const relationTextsUnique = new Set(detail.relations).size;
    check("KG-FINAL-UI-07 55 条证据分页与顺序", detail.evidence.length === 55 && detail.evidence.every((quote, i) => quote === nodeDetail.evidence[i].quote), JSON.stringify({ actual: detail.evidence.length, expected: nodeDetail.evidence.length }));
    check("KG-FINAL-UI-08 601 条关联关系分页去重", detail.relations.length === 601 && relationTextsUnique === 601, JSON.stringify({ count: detail.relations.length, unique: relationTextsUnique }));
    await shot("knowledge-graph-601-relations.png");

    runSql(`UPDATE knowledge_graph_publications SET active_run_id=${sqlText(run2)} WHERE space_id=${sqlText(spaceId)};`);
    await evaluate("window.__kgSwitch=true; true");
    await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('1/1 个知识点')", 30000);
    const switched = await evaluate("({hint:document.querySelector('.kg-toolbar .hint')?.textContent,detail:!!document.querySelector('.kg-detail'),error:document.querySelector('.kg-error')?.textContent??'',log:window.__kgGraphLog.slice(-3)})");
    const preserveRequest = switched.log.some((item) => item.url.includes("types=entity") && item.url.includes("limit=120"));
    check("KG-FINAL-UI-10 空闲状态感知外部发布，清除旧详情并保留筛选/数量", !switched.detail && !switched.error && preserveRequest, JSON.stringify(switched));
    runSql(`UPDATE knowledge_graph_publications SET active_run_id=${sqlText(run1)} WHERE space_id=${sqlText(spaceId)};`);
    await evaluate("window.__kgSwitch=false; true");
    await waitFor(`document.querySelector('.kg-toolbar .hint')?.textContent?.includes('${entityCount}/${entityCount} 个知识点')`, 30000);
    const parallel = await evaluate("({hint:document.querySelector('.kg-toolbar .hint')?.textContent,detail:!!document.querySelector('.kg-detail'),running:window.__kgSwitch,log:window.__kgGraphLog.slice(-4)})");
    check("KG-FINAL-UI-29 并行运行状态也切换到新发布版", !parallel.detail && parallel.log.some((item) => item.runId === run1 && item.finished > 0), JSON.stringify(parallel));
    runSql(`UPDATE knowledge_graph_publications SET active_run_id=${sqlText(run2)} WHERE space_id=${sqlText(spaceId)};`);
    await evaluate("window.__kgSwitch=true; true");
    await waitFor("document.querySelector('.kg-toolbar .hint')?.textContent?.includes('1/1 个知识点')", 30000);
    const run2Nodes = (await getApi(`/knowledge/spaces/${spaceId}/graph?limit=200&types=entity`)).nodes;
    await clickNode(run2Nodes);
    await waitFor("document.querySelectorAll('.kg-evidence').length === 50");
    await evaluate(`(() => { const s=[...document.querySelectorAll('.kg-detail section')].find(x=>x.querySelector('h3')?.textContent==='原文证据'); s.querySelector('.kg-detail-more').click(); return true; })()`);
    await waitFor("document.querySelectorAll('.kg-evidence').length === 55");
    const newEvidence = await evaluate("[...document.querySelectorAll('.kg-evidence p')].map(x=>x.textContent)");
    check("KG-FINAL-UI-11 新发布版本只显示本版证据", newEvidence.length === 55 && newEvidence.every((quote) => quote === "**Node-0**"), JSON.stringify(newEvidence.slice(0, 3)));

    const run2NodeDetail = await getApi(`/knowledge/nodes/${nodeIds[0]}?limit=200&expectedRunId=${run2}`);
    await evaluate("document.querySelector('.kg-evidence button').click(); true");
    await waitFor(`location.pathname === '/pages/${pageId}'`);
    const firstUrl = new URL(await evaluate("location.href"));
    const firstTarget = run2NodeDetail.evidence[0];
    const targetParamsOk = firstUrl.searchParams.get("chunkId") === firstTarget.chunkId && firstUrl.searchParams.get("chunkOrdinal") === String(firstTarget.chunkOrdinal) && firstUrl.searchParams.get("quote") === firstTarget.quote && Number(firstUrl.searchParams.get("startOffset")) === firstTarget.startOffset && Number(firstUrl.searchParams.get("endOffset")) === firstTarget.endOffset && Number(firstUrl.searchParams.get("pageRevision")) === firstTarget.pageRevision && Number(firstUrl.searchParams.get("indexVersion")) === firstTarget.indexVersion && JSON.parse(firstUrl.searchParams.get("anchor")).startLine === 1;
    check("KG-FINAL-UI-09 证据按钮跳转且链接参数无损", targetParamsOk, firstUrl.href);

    const expectations = [
      { target: node0Targets[0], text: "Node-0", marker: "Bold-0" },
      { target: node0Targets[1], text: "Node-0", marker: "Link-0" },
      { target: node0Targets[2], text: "Node-0 Node-1 Table-0", marker: "Table-0" },
      { target: find("Node-1 | Table-0"), text: "Node-1 Table-0", marker: "Table-0" },
      { target: node0Targets[3], text: "Node-0", marker: "Relation-0" },
    ];
    for (let i = 0; i < expectations.length; i++) {
      const item = expectations[i];
      const params = new URLSearchParams({ chunkId, anchor, quote: item.target.quote, startOffset: String(item.target.startOffset), endOffset: String(item.target.endOffset) });
      await send("Page.navigate", { url: `${web}/pages/${pageId}?${params}` });
      const ready = await waitFor(`(() => { const s=window.getSelection(); return !!document.querySelector('.reader-body .md') && s && s.rangeCount>0 && s.toString().trim().length>0; })()`);
      const selected = await evaluate(`(() => { const s=window.getSelection(); const e=s.anchorNode instanceof Element?s.anchorNode:s.anchorNode?.parentElement; return {text:s.toString().replace(/\\s+/g,' ').trim(),block:e?.closest('p,h1,h2,h3,li,td,th,tr,pre,blockquote')?.textContent??'',row:e?.closest('tr')?.textContent??'',ranges:s.rangeCount}; })()`);
      check(`KG-FINAL-UI-${i === 3 ? 26 : 12 + i} Markdown 证据定位 ${item.marker}`, ready && selected.text === item.text && (selected.block.includes(item.marker) || selected.row.includes(item.marker)) && selected.ranges > 0, JSON.stringify(selected));
    }
    await shot("knowledge-graph-evidence-selection.png");

    const repeatParams = new URLSearchParams({ chunkId: repeatChunkId, chunkOrdinal: String(repeatOrdinal), anchor: repeatAnchor, quote: "**Node-0**", startOffset: String(repeatLocalOffset), endOffset: String(repeatLocalOffset + 8), pageRevision: "1", indexVersion: "1" });
    await send("Page.navigate", { url: `${web}/pages/${pageId}?${repeatParams}` });
    const repeatReady = await waitFor(`(() => { const s=window.getSelection(); const e=s.anchorNode instanceof Element?s.anchorNode:s.anchorNode?.parentElement; return s.rangeCount>0 && s.toString()==='Node-0' && e?.closest('p')?.textContent?.includes('Repeat-Second'); })()`);
    const repeatSelection = await evaluate(`(() => { const s=window.getSelection(); const e=s.anchorNode instanceof Element?s.anchorNode:s.anchorNode?.parentElement; return {text:s.toString(),block:e?.closest('p')?.textContent??''}; })()`);
    check("KG-FINAL-UI-21 重复 chunk 证据定位到第二处", repeatReady && repeatSelection.block.includes("Repeat-Second"), JSON.stringify(repeatSelection));

    const staleParams = new URLSearchParams({ chunkId, anchor, quote: expectations[0].target.quote, startOffset: String(expectations[0].target.startOffset), endOffset: String(expectations[0].target.endOffset), pageRevision: "2", indexVersion: "1" });
    await send("Page.navigate", { url: `${web}/pages/${pageId}?${staleParams}` });
    await waitFor("[...document.querySelectorAll('.kg-notice')].some(x=>x.textContent.includes('证据已过期'))");
    const staleSelection = await evaluate("window.getSelection()?.toString() ?? ''");
    check("KG-FINAL-UI-16 过期修订证据不错误高亮", staleSelection === "", staleSelection);

    const imageParams = new URLSearchParams({ chunkId: "", anchor: "{}", quote: imageQuote, startOffset: String(imageOffset), endOffset: String(imageOffset + imageQuote.length), pageRevision: "1", indexVersion: "1" });
    await evaluate("window.__kgDelayPage=true; true");
    await evaluate(`history.pushState({}, '', '/pages/${imagePageId}?${imageParams}'); window.dispatchEvent(new PopStateEvent('popstate')); true`);
    const crossPageWaiting = await waitFor(`location.pathname === '/pages/${imagePageId}' && !document.querySelector('.reader-body') && (window.getSelection()?.toString() ?? '') === ''`);
    const crossPageState = await evaluate("({path:location.pathname,reader:!!document.querySelector('.reader-body'),selection:window.getSelection()?.toString()??''})");
    check("KG-FINAL-UI-30 SPA 跨页等待期间不沿用旧页面快照", crossPageWaiting && crossPageState.path === `/pages/${imagePageId}` && !crossPageState.reader && crossPageState.selection === "", JSON.stringify(crossPageState));
    const imageReady = await waitFor("document.querySelector('.reader-body img.evidence-image-target')?.alt === 'Diagram'");
    const imageFocus = await evaluate("(() => { const images=[...document.querySelectorAll('.reader-body img')]; const active=document.activeElement; return {count:images.length,activeAlt:active instanceof HTMLImageElement?active.alt:'',activeIndex:images.indexOf(active),selection:window.getSelection()?.toString()??''}; })()");
    check("KG-FINAL-UI-28 纯图片证据按 alt 顺序聚焦第二张图", imageReady && imageFocus.count === 2 && imageFocus.activeAlt === "Diagram" && imageFocus.activeIndex === 1 && imageFocus.selection === "", JSON.stringify(imageFocus));

    check("KG-FINAL-UI-17 无失败请求", badRequests.length === 0, JSON.stringify(badRequests));
    check("KG-FINAL-UI-18 无控制台错误", consoleErrors.length === 0, JSON.stringify(consoleErrors));
  } finally {
    try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
} catch (error) {
  check("KG-FINAL-UI-EXEC", false, `${String(error)} requests=${JSON.stringify(badRequests)} console=${JSON.stringify(consoleErrors)}`);
} finally {
  if (seeded) {
    try { runSql(`DELETE FROM spaces WHERE id=${sqlText(spaceId)};`); } catch (error) { check("KG-FINAL-UI-CLEANUP", false, String(error)); }
  }
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
