import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const pageId = process.argv[3] ?? "01a216be-b7e4-77a6-8e29-56d5f1fdc783";
const edgePath = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const port = 11270 + (process.pid % 300);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const login = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
assert.equal(login.status, 200);
const cookies = (login.headers.getSetCookie?.() ?? []).map((cookie) => {
  const pair = cookie.split(";")[0];
  const index = pair.indexOf("=");
  return { name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/" };
});
const profile = mkdtempSync(join(tmpdir(), "kh-diagram-ui-"));
const edge = spawn(edgePath, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });

try {
  let targets;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await sleep(250);
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (targets.some((target) => target.type === "page")) break;
    } catch {}
  }
  const target = targets.find((item) => item.type === "page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const message = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (message.result?.exceptionDetails) throw new Error(message.result.exceptionDetails.text);
    return message.result?.result?.value;
  };
  const waitFor = async (expression, timeout = 150000) => {
    const deadline = Date.now() + timeout;
    do {
      const value = await evaluate(expression);
      if (value) return value;
      await sleep(300);
    } while (Date.now() < deadline);
    const detail = await evaluate(`document.body.innerText.slice(-3000)`);
    throw new Error(`UI wait timed out: ${expression}\n${detail}`);
  };
  const clickText = async (text) => evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(text)}&&!x.disabled); if(!b)return false; b.click(); return true; })()`);
  const fillPrompt = async (prompt) => evaluate(`(() => { const el=document.querySelector('.ai-diagram-prompt'); if(!el)return false; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,${JSON.stringify(prompt)}); el.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
  const objectCount = () => evaluate(`fetch('/pages/${pageId}').then(r=>r.json()).then(p=>p.objects.length)`);

  await send("Page.enable");
  await send("Runtime.enable");
  for (const cookie of cookies) await send("Network.setCookie", cookie);
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${base}/pages/${pageId}` });
  await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='编辑')`, 30000);
  const initialObjects = await objectCount();
  await clickText("编辑");
  await waitFor(`!!document.querySelector('.reader-editor > textarea')`, 10000);
  await evaluate(`(() => { const el=document.querySelector('.reader-editor > textarea'); const at=el.value.indexOf('临时验证文档。'); el.focus(); el.setSelectionRange(at,at+'临时验证文档。'.length); return true; })()`);
  await clickText("AI 绘图");
  await waitFor(`!!document.querySelector('.ai-diagram-panel')`, 10000);
  const context = await evaluate(`({ checked:document.querySelector('.ai-diagram-check input').checked, text:document.querySelector('.ai-diagram-check').textContent, editorDisabled:document.querySelector('.reader-editor > textarea').disabled })`);
  assert.equal(context.checked, true);
  assert.equal(context.editorDisabled, true);
  assert.match(context.text, /7 字/);
  await evaluate(`document.querySelector('.reader-editor > textarea').setSelectionRange(0,0)`);
  checks.push("R-693 editor_opens_diagram_with_selected_context");

  await fillPrompt("画一个输入、处理、输出三段式流程图，浅色背景，中文标签");
  await clickText("生成图示");
  await waitFor(`(() => { const img=document.querySelector('.ai-diagram-preview img'); return img?.complete && img.naturalWidth>0; })()`);
  assert.match(await evaluate(`document.querySelector('.ai-diagram-preview img').src`), /^blob:/);
  await clickText("关闭");
  await waitFor(`!document.querySelector('.ai-diagram-panel')`, 10000);
  assert.equal(await objectCount(), initialObjects);
  checks.push("R-694 preview_blob_renders_and_cancel_creates_no_object");

  await evaluate(`(() => { const el=document.querySelector('.reader-editor > textarea'); const at=el.value.indexOf('临时验证文档。'); el.focus(); el.setSelectionRange(at,at+'临时验证文档。'.length); return true; })()`);
  await clickText("AI 绘图");
  await waitFor(`!!document.querySelector('.ai-diagram-prompt')`, 10000);
  await fillPrompt("画一个输入、处理、输出三段式流程图，浅色背景，中文标签");
  await clickText("生成图示");
  await waitFor(`(() => { const img=document.querySelector('.ai-diagram-preview img'); return img?.complete && img.naturalWidth>0; })()`);
  const firstPreview = await evaluate(`document.querySelector('.ai-diagram-preview img').src`);
  await clickText("重新生成");
  const secondPreview = await waitFor(`(() => { const img=document.querySelector('.ai-diagram-preview img'); return img?.complete && img.naturalWidth>0 && img.src!==${JSON.stringify(firstPreview)} ? img.src : ''; })()`);
  assert.match(secondPreview, /^blob:/);
  checks.push("R-695 regenerate_replaces_preview");

  await clickText("插入文档");
  await waitFor(`!document.querySelector('.ai-diagram-panel')`, 20000);
  const draft = await evaluate(`document.querySelector('.reader-editor > textarea').value`);
  assert.match(draft, /!\[.*\]\(\/pages\/.*\/objects\/.*\/preview\)/);
  assert.ok(draft.startsWith("# AI 绘图探针"));
  checks.push("R-696 insert_markdown_preserves_document");

  await clickText("保存");
  await waitFor(`!document.querySelector('.reader-editor > textarea')`, 30000);
  await evaluate(`document.querySelector('.reader-body .md img')?.scrollIntoView({block:'center'})`);
  await waitFor(`(() => { const img=document.querySelector('.reader-body .md img'); return img?.complete && img.naturalWidth>0; })()`);
  assert.match(await evaluate(`document.querySelector('.reader-body .md img').src`), /\/objects\/[^/]+\/preview$/);
  assert.equal(await objectCount(), initialObjects + 1);
  checks.push("R-697 save_and_reader_render_persisted_svg");

  const cas = await evaluate(`(async () => {
    const page=await (await fetch('/api/v1/pages/${pageId}')).json();
    const csrf=document.cookie.split('; ').find(x=>x.startsWith('kh_csrf='))?.slice('kh_csrf='.length)||'';
    const save=(markdown)=>fetch('/api/v1/pages/${pageId}/content',{method:'PUT',headers:{'content-type':'application/json','x-csrf-token':csrf,'if-match':String(page.revision)},body:JSON.stringify({markdown})});
    const bodies=['# CAS A\\n\\n并发写入 A','# CAS B\\n\\n并发写入 B'];
    const responses=await Promise.all(bodies.map(save));
    const statuses=await Promise.all(responses.map(r=>r.status));
    const winner=bodies[statuses.indexOf(200)];
    const finalPage=await (await fetch('/api/v1/pages/${pageId}')).json();
    return {statuses,winner,markdown:finalPage.content.markdown,revision:finalPage.revision,baseRevision:page.revision};
  })()`);
  assert.deepEqual([...cas.statuses].sort(), [200, 409]);
  assert.equal(cas.markdown, cas.winner);
  assert.equal(cas.revision, cas.baseRevision + 1);
  checks.push("R-698 concurrent_save_revision_cas");
  console.log(`AI diagram UI probe: ${checks.length}/${checks.length}`);
  for (const check of checks) console.log(`  PASS ${check}`);
  ws.close();
} finally {
  try { execFileSync("taskkill", ["/PID", String(edge.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
}
