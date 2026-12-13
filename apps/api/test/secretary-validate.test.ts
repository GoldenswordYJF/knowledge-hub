import test from "node:test";
import assert from "node:assert/strict";
import {
  SecretaryValidationError,
  hasCycle,
  isDescendant,
  normalizeAiTasks,
  validateBulkTasks,
  wouldCreateCycle,
} from "../src/secretary/secretary-validate";

const now = new Date("2026-12-12T02:00:00Z");
const tz = "Asia/Shanghai";

test("提取结果：坏元素被丢弃，依赖下标重映射", () => {
  const r = normalizeAiTasks({
    tasks: [
      { title: "收集数据", dueAt: "2026-12-15", priority: "high" },
      { title: "" },
      { title: "写初稿", dependsOn: [0, 1], priority: "bogus" },
    ],
  }, now, tz);
  assert.equal(r.dropped, 1);
  assert.equal(r.tasks.length, 2);
  assert.equal(r.tasks[1]!.priority, "normal");
  assert.deepEqual(r.tasks[1]!.dependsOn, [0]);
});

test("提取结果：环直接判非法", () => {
  assert.throws(() => normalizeAiTasks({
    tasks: [
      { title: "A", dependsOn: [1] },
      { title: "B", dependsOn: [0] },
    ],
  }, now, tz), SecretaryValidationError);
});

test("批量：非法下标/自引用/越界被拒绝", () => {
  assert.throws(() => validateBulkTasks([{ title: "A", dependsOn: [0] }], now, tz), SecretaryValidationError);
  assert.throws(() => validateBulkTasks([
    { title: "A", dependsOn: [1] },
    { title: "B" },
    { title: "C", dependsOn: [5] },
  ], now, tz), SecretaryValidationError);
  assert.throws(() => validateBulkTasks([], now, tz), SecretaryValidationError);
});

test("批量：标题 121 字被拒绝", () => {
  assert.throws(() => validateBulkTasks([{ title: "题".repeat(121) }], now, tz), SecretaryValidationError);
  assert.equal(validateBulkTasks([{ title: "题".repeat(120) }], now, tz)[0]!.title.length, 120);
});

test("批量：优先级仅接受 low/normal/high", () => {
  assert.throws(() => validateBulkTasks([{ title: "A", priority: "urgent" }], now, tz), SecretaryValidationError);
  assert.equal(validateBulkTasks([{ title: "A" }], now, tz)[0]!.priority, "normal");
  assert.equal(validateBulkTasks([{ title: "A", priority: "high" }], now, tz)[0]!.priority, "high");
});

test("批量：依赖必须是整数下标数组", () => {
  assert.throws(() => validateBulkTasks([
    { title: "A" },
    { title: "B", dependsOn: ["1"] },
  ], now, tz), SecretaryValidationError);
  assert.throws(() => validateBulkTasks([{ title: "A", dependsOn: "x" }], now, tz), SecretaryValidationError);
});

test("批量：超过 20 条被拒绝", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ title: `任务 ${i}` }));
  assert.throws(() => validateBulkTasks(rows, now, tz), SecretaryValidationError);
});

test("批量：detail 超过 2000 字被截断", () => {
  const r = validateBulkTasks([{ title: "A", detail: "d".repeat(2001) }], now, tz);
  assert.equal(r[0]!.detail.length, 2000);
});

test("批量：合法 DAG 通过并保留依赖", () => {
  const r = validateBulkTasks([
    { title: "A" },
    { title: "B", dependsOn: [0] },
    { title: "C", dependsOn: [0, 1] },
  ], now, tz);
  assert.deepEqual(r[2]!.dependsOn, [0, 1]);
});

test("环检测", () => {
  assert.equal(hasCycle([["a", "b"], ["b", "a"]]), true);
  assert.equal(hasCycle([["a", "b"], ["b", "c"]]), false);
  assert.equal(wouldCreateCycle([["a", "b"]], "b", ["a"]), true);
  assert.equal(wouldCreateCycle([["a", "b"]], "c", ["a"]), false);
});

test("后代判断", () => {
  const parentOf = new Map<string, string | null>([["a", null], ["b", "a"], ["c", "b"]]);
  assert.equal(isDescendant(parentOf, "c", "a"), true);
  assert.equal(isDescendant(parentOf, "a", "c"), false);
});
