import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docs = resolve(root, "..", "docs");
const files = {
  requirements: resolve(docs, "LLM知识库协作系统-需求文档-v0.3.md"),
  overview: resolve(docs, "design", "README.md"),
  architecture: resolve(docs, "design", "01-业务需求与技术架构.md"),
  features: resolve(docs, "design", "02-功能设计.md"),
  ui: resolve(docs, "design", "03-界面设计.md"),
  api: resolve(docs, "design", "04-接口设计.md"),
  db: resolve(docs, "design", "05-数据库设计.md"),
  flow: resolve(docs, "design", "06-交互流程.md"),
  m1: resolve(root, "M1-实现计划.md"),
  readme: resolve(root, "README.md"),
};
const text = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, readFileSync(file, "utf8")]));
let pass = 0;
let fail = 0;

function check(name, run) {
  try {
    run();
    console.log(`PASS  ${name}`);
    pass += 1;
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error.message);
    fail += 1;
    process.exitCode = 1;
  }
}

check("需求版本与 M2 安卓范围", () => {
  assert.match(text.requirements, /^# LLM 知识库协作系统 需求文档 v0\.3\.1$/m);
  assert.match(text.requirements, /\| M2（P1） \|[^\n]*安卓原生 APP/);
  assert.match(text.requirements, /^### 4\.11 安卓原生 APP（M2）$/m);
});

check("FR-MOB1–M10 完整且唯一", () => {
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(text.requirements.match(new RegExp(`^\\| FR-MOB${i} \\|`, "gm"))?.length, 1, `FR-MOB${i}`);
  }
});

check("需求验收 1–22 连续", () => {
  const section = text.requirements.split("## 8. 验收标准")[1]?.split("## 9.")[0] ?? "";
  const ids = [...section.matchAll(/^(\d+)\. \*\*/gm)].map((match) => Number(match[1]));
  assert.deepEqual(ids, Array.from({ length: 22 }, (_, i) => i + 1));
});

check("功能与 ADR 对齐", () => {
  assert.match(text.features, /^\| F-36 \| 安卓原生 APP \|/m);
  assert.match(text.features, /^\| F-37 \| 移动 API 与设备服务 \|/m);
  assert.match(text.overview, /^\| ADR-17 \|/m);
  assert.match(text.architecture, /^\| ADR-17 \|/m);
});

check("安卓界面规格存在", () => {
  assert.match(text.ui, /^### 4\.6\.11 安卓原生 APP（M2）$/m);
  for (const term of ["TalkBack", "48dp", "WorkManager", "Last-Event-ID", "Keystore"]) {
    assert.ok(text.ui.includes(term), term);
  }
});

check("移动 API 契约完整", () => {
  for (const term of [
    "/auth/device/login", "/auth/device/refresh", "/auth/devices", "/client/config",
    "/uploads/{uploadId}/parts/{partNumber}/sign", "206", "Range", "Last-Event-ID",
    "STREAM_EXPIRED", "/notifications/push/devices", "/sync/bootstrap", "/sync/changes",
    "ACL_CHANGED", "METADATA_CONFLICT", "requestId", "nextCursor", "hasMore", "kh://pages/{pageId}",
  ]) {
    assert.ok(text.api.includes(term), term);
  }
});

check("移动数据模型与保留策略完整", () => {
  assert.match(text.db, /^### 6\.8\.1 安卓移动数据模型（M2 逻辑设计）$/m);
  for (const table of ["device_sessions", "device_refresh_tokens", "push_devices", "upload_sessions", "upload_parts", "sync_changes", "sync_cursors", "ai_streams", "ai_stream_events"]) {
    assert.ok(text.db.includes(`\`${table}\``), table);
  }
  assert.match(text.db, /仅保留年龄 ≤5 分钟的最近 1000 条/);
});

check("安卓交互链路与验收 1–22 连续", () => {
  assert.match(text.flow, /^### F-12 安卓核心办公与弱网恢复（M2）$/m);
  const section = text.flow.split("## 7.7 验收路径")[1] ?? "";
  const ids = [...section.matchAll(/^\|\s*(\d+)\s*\|/gm)].map((match) => Number(match[1]));
  assert.deepEqual(ids, Array.from({ length: 22 }, (_, i) => i + 1));
});

check("Web 与 M1 既有契约保留", () => {
  assert.match(text.api, /^\| POST \| `\/auth\/reset-password` \|/m);
  assert.match(text.api, /^\| GET \| `\/auth\/ws-ticket` \|/m);
  assert.match(text.api, /`kh_session` Cookie/);
  assert.match(text.api, /Web Cookie 请求必须带 `X-CSRF-Token`/);
  assert.match(text.ui, /\[prototype\/index\.html\]\(prototype\/index\.html\)/);
});

check("跨文档修订项闭环", () => {
  assert.match(text.features, /Cookie 认证的所有非 GET 请求校验/);
  assert.match(text.api, /^\| DELETE \| `\/auth\/devices` \|/m);
  assert.match(text.requirements, /单个\/全部注销/);
  assert.match(text.ui, /单个\/全部注销/);
  assert.match(text.flow, /单个\/全部设备注销即时失效/);
  assert.match(text.api, /完整一致快照/);
  assert.match(text.api, /快照翻完后以 `syncCursor`/);
  assert.match(text.db, /快照翻完后以 `syncCursor`/);
  assert.match(text.api, /具备空间内任一页面可见权限的用户（含 ACL 例外）/);
  assert.match(text.api, /本地草稿与用户待同步操作保留，提交前重新鉴权/);
  assert.match(text.features, /默认通知只带 ID\/类型/);
  assert.match(text.api, /深链与 token 均不入推送/);
  assert.match(text.api, /`startLine\/endLine \+ headingPath`/);
  assert.match(text.api, /`pageNo \+ paragraphIndex`/);
  assert.match(text.api, /只返回当前 ACL 可见页/);
  assert.match(text.api, /按当前 ACL 行级过滤/);
  assert.doesNotMatch(text.features, /清除该空间缓存/);
  assert.doesNotMatch(text.db, /客户端清空该空间缓存/);
});

check("M2 与 M3 边界一致", () => {
  assert.match(text.requirements, /匿名公开分享深链依赖 M3/);
  assert.match(text.api, /匿名 `\/s\/\{token\}` 分享深链属 M3/);
  assert.match(text.m1, /安卓原生 APP 与移动 API/);
  assert.ok(text.m1.includes("不得回流 M1"));
  assert.match(text.readme, /\/api\/v1`、OpenAPI 与设备会话已实现/);
  assert.match(text.readme, /安卓 APP 及其余移动 API 尚未实现/);
});

check("修改文档相对链接可解析", () => {
  let links = 0;
  for (const file of Object.values(files)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].split("#")[0];
      if (!target || /^[a-z]+:/i.test(target) || target.startsWith("/")) continue;
      assert.ok(existsSync(resolve(dirname(file), target)), `${file}: ${target}`);
      links += 1;
    }
  }
  assert.ok(links >= 20, `relative links=${links}`);
});

console.log(`\nPASS=${pass} FAIL=${fail}`);
