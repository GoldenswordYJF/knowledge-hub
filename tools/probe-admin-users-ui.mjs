// Windows 侧运行：node tools/probe-admin-users-ui.mjs [baseUrl]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const PORT = 10400 + (process.pid % 300);
const OUT = "var/admin-users-ui";
const RUN = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const EMAIL = `probe-admin-ui-${RUN}@kh.local`;
const BLOCK_EMAIL = `probe-admin-ui-block-${RUN}@kh.local`;
const PASSWORD = "ProbeAdminUI!2026";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const userIds = [];
const spaceIds = [];
let pass = 0;
let fail = 0;

const chk = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` | ${detail}` : ""}`);
  ok ? pass++ : fail++;
};
const psql = (sql) => execFileSync("wsl.exe", ["-d", "ubuntu-fpga", "--", "docker", "exec", "kh-pg", "psql", "-q", "-tA", "-U", "kh", "-d", "kh", "-c", sql], { stdio: "ignore" });
const clearRateKeys = () => execFileSync("wsl.exe", ["-d", "ubuntu-fpga", "--", "bash", "-lc", 'keys=$(docker exec kh-redis redis-cli -n 0 --scan --pattern "kh:login-rate:*" | tr -d "\\r"); if [ -n "$keys" ]; then docker exec kh-redis redis-cli -n 0 DEL $keys >/dev/null; fi'], { stdio: "ignore" });

clearRateKeys();
const login = await fetch(`${base}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@kh.local", password: "change_me_admin" }),
});
const cookies = (login.headers.getSetCookie?.() ?? []).map((value) => {
  const pair = value.split(";", 1)[0];
  const index = pair.indexOf("=");
  return { name: pair.slice(0, index), value: pair.slice(index + 1), domain: "127.0.0.1", path: "/" };
});
const cookie = cookies.map((item) => `${item.name}=${item.value}`).join("; ");
const csrf = cookies.find((item) => item.name === "kh_csrf")?.value ?? "";
const api = async (path, options = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...options,
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
    headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json", ...options.headers },
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
};
chk("登录拿到会话", login.status === 200 && !!csrf);
const me = await api("/auth/me");
const adminId = me.payload?.user?.id ?? "";

const profile = mkdtempSync(join(tmpdir(), "kh-adminui-"));
const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1600,1000", "about:blank"], { stdio: "ignore" });
const badRequests = [];
const consoleErrors = [];
let ws;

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
  if (!page) throw new Error("Edge CDP 页面未就绪");
  ws = new WebSocket(page.webSocketDebuggerUrl);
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
    }
    if (message.method === "Network.responseReceived" && message.params.response.status >= 400)
      badRequests.push({ status: message.params.response.status, url: message.params.response.url.slice(-100) });
    if (message.method === "Runtime.exceptionThrown")
      consoleErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error")
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" ").slice(0, 200));
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const next = id++;
    pending.set(next, resolve);
    ws.send(JSON.stringify({ id: next, method, params }));
  });
  const evaluate = async (expression, awaitPromise = false) =>
    (await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true })).result?.value;
  const waitFor = async (expression, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evaluate(expression)) return true;
      await sleep(100);
    }
    return false;
  };
  const setInput = async (selector, value) => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;
  })()`);
  const rowExpression = (email) => `[...document.querySelectorAll('.table tbody tr')].find(tr => tr.children[0]?.textContent === ${JSON.stringify(email)})`;
  const rowInfo = (email) => evaluate(`(() => {
    const row = ${rowExpression(email)};
    return row ? { name: row.children[1].textContent, role: row.children[3].textContent, status: row.children[4].textContent, actions: [...row.querySelectorAll('button')].map(b => b.textContent) } : null;
  })()`);
  const clickRowAction = (email, label) => evaluate(`(() => {
    const row = ${rowExpression(email)};
    const button = [...row.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)});
    if (!button) return false;
    button.click();
    return true;
  })()`);
  const fillCreate = async (email, password = PASSWORD) => {
    await setInput(".card .field:nth-child(1) input", "界面探针用户");
    await setInput(".card .field:nth-child(2) input", email);
    await setInput(".card .field:nth-child(3) input", password);
  };

  await send("Network.enable");
  await send("Page.enable");
  await send("Runtime.enable");
  for (const item of cookies) await send("Network.setCookie", item);
  mkdirSync(OUT, { recursive: true });
  await send("Page.navigate", { url: `${base}/admin?tab=users` });
  await waitFor(`document.querySelector('.admin-main h1')?.textContent === '用户' && document.querySelectorAll('.table tbody tr').length > 0`);

  const adminRow = await rowInfo("admin@kh.local");
  chk("AU-01 系统管理员保护", adminRow?.role === "系统管理员" && adminRow.actions.length === 1 && adminRow.actions[0] === "编辑", JSON.stringify(adminRow));

  await fillCreate(EMAIL, "short");
  const weakDisabled = await evaluate(`[...document.querySelectorAll('.card button')].find(b => b.textContent === '创建用户').disabled`);
  await fillCreate(EMAIL);
  await evaluate(`[...document.querySelectorAll('.card button')].find(b => b.textContent === '创建用户').click()`);
  const created = await waitFor(`!!${rowExpression(EMAIL)}`);
  chk("AU-02 新建用户", weakDisabled === true && created, `weakDisabled=${weakDisabled}`);
  const listed = await api("/admin/users");
  const createdUser = listed.payload?.find((user) => user.email === EMAIL);
  if (createdUser?.id) userIds.push(createdUser.id);
  else chk("AU-02 新建用户", false, "无法取得新用户 ID");

  await clickRowAction(EMAIL, "编辑");
  await waitFor(`!!document.querySelector('[aria-label="编辑用户"]')`);
  const usageText = await evaluate(`document.querySelector('[aria-label="编辑用户"] .hint')?.textContent ?? ''`);
  await setInput('[aria-label="编辑用户"] .field:nth-child(1) input', "界面探针已改名");
  await evaluate(`[...document.querySelectorAll('[aria-label="编辑用户"] button')].find(b => b.textContent === '保存').click()`);
  const renamed = await waitFor(`(() => { const row = ${rowExpression(EMAIL)}; return row?.children[1]?.textContent === '界面探针已改名'; })()`);
  chk("AU-03 编辑与占用统计", renamed && /会话 \d+/.test(usageText), usageText);

  await clickRowAction(EMAIL, "停用");
  const disabled = await waitFor(`(() => { const row = ${rowExpression(EMAIL)}; return row?.children[4]?.textContent === 'disabled'; })()`);
  await clickRowAction(EMAIL, "启用");
  const enabled = await waitFor(`(() => { const row = ${rowExpression(EMAIL)}; return row?.children[4]?.textContent === 'active'; })()`);
  chk("AU-04 停用与启用", disabled && enabled);

  await clickRowAction(EMAIL, "删除");
  await waitFor(`!!document.querySelector('[aria-label="删除用户"]')`);
  const canDelete = await evaluate(`(() => {
    const dialog = document.querySelector('[aria-label="删除用户"]');
    return dialog.textContent.includes('没有业务或审计引用') && ![...dialog.querySelectorAll('button')].find(b => b.textContent === '确认删除').disabled;
  })()`);
  await evaluate(`[...document.querySelectorAll('[aria-label="删除用户"] button')].find(b => b.textContent === '确认删除').click()`);
  const removed = await waitFor(`!${rowExpression(EMAIL)}`);
  chk("AU-05 删除无引用用户", canDelete && removed);

  await fillCreate(BLOCK_EMAIL);
  await evaluate(`[...document.querySelectorAll('.card button')].find(b => b.textContent === '创建用户').click()`);
  const blockedCreated = await waitFor(`!!${rowExpression(BLOCK_EMAIL)}`);
  const blockedList = await api("/admin/users");
  const blockedUser = blockedList.payload?.find((user) => user.email === BLOCK_EMAIL);
  if (blockedUser?.id) userIds.push(blockedUser.id);
  const space = await api("/spaces", { method: "POST", body: { name: `AU ${RUN}` } });
  if (space.payload?.id) spaceIds.push(space.payload.id);
  if (!blockedCreated || !blockedUser?.id || !space.payload?.id) {
    chk("AU-06 引用阻塞准备", false, JSON.stringify({ blockedCreated, userId: blockedUser?.id, space: space.payload }));
  } else {
    psql(`UPDATE spaces SET owner_id='${blockedUser.id}' WHERE id='${space.payload.id}'`);
    await clickRowAction(BLOCK_EMAIL, "删除");
    await waitFor(`!!document.querySelector('[aria-label="删除用户"]')`);
    const blocker = await evaluate(`(() => {
      const dialog = document.querySelector('[aria-label="删除用户"]');
      return { text: dialog.textContent, disabled: [...dialog.querySelectorAll('button')].find(b => b.textContent === '确认删除').disabled };
    })()`);
    chk("AU-06 业务引用阻止删除", blocker.text.includes("拥有的空间：1") && blocker.disabled, blocker.text);
    await evaluate(`[...document.querySelectorAll('[aria-label="删除用户"] button')].find(b => b.textContent === '关闭').click()`);
    await waitFor(`!document.querySelector('[aria-label="删除用户"]')`);
    psql(`DELETE FROM spaces WHERE id='${space.payload.id}'`);
    spaceIds.splice(spaceIds.indexOf(space.payload.id), 1);
    await send("Page.reload", { ignoreCache: true });
    await waitFor(`!!${rowExpression(BLOCK_EMAIL)}`);
    await clickRowAction(BLOCK_EMAIL, "删除");
    await waitFor(`!!document.querySelector('[aria-label="删除用户"]')`);
    await evaluate(`[...document.querySelectorAll('[aria-label="删除用户"] button')].find(b => b.textContent === '确认删除').click()`);
    const unblocked = await waitFor(`!${rowExpression(BLOCK_EMAIL)}`);
    chk("AU-07 清理引用后可删除", unblocked);
  }

  await clickRowAction("admin@kh.local", "编辑");
  await waitFor(`!!document.querySelector('[aria-label="编辑用户"]')`);
  const adminProtected = await evaluate(`document.querySelector('[aria-label="编辑用户"] select').disabled`);
  await evaluate(`[...document.querySelectorAll('[aria-label="编辑用户"] button')].find(b => b.textContent === '关闭').click()`);
  chk("AU-08 管理员编辑状态受保护", adminProtected === true);
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, "admin-users.png"), Buffer.from(screenshot.data, "base64"));
  chk("AU-09 无失败请求", badRequests.length === 0, JSON.stringify(badRequests));
  chk("AU-10 无控制台错误", consoleErrors.length === 0, JSON.stringify(consoleErrors));
} finally {
  for (const spaceId of spaceIds) psql(`DELETE FROM spaces WHERE id='${spaceId}'`);
  for (const userId of userIds) await api(`/admin/users/${userId}`, { method: "DELETE" }).catch(() => ({ status: 0 }));
  psql(`DELETE FROM users WHERE email IN ('${EMAIL}','${BLOCK_EMAIL}') AND is_system_admin=false`);
  clearRateKeys();
  edge.kill();
  ws?.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
