import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TZ, dueRange, isValidTimeZone, parseDueAt, zonedLocalToUtc } from "../src/secretary/secretary-time";

test("date-only 按本地 09:00 转 UTC", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = parseDueAt("2026-12-16", now, "Asia/Shanghai");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value?.toISOString(), "2026-12-16T01:00:00.000Z");
});

test("带偏移的 ISO 原样解析", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = parseDueAt("2026-12-16T18:30:00+08:00", now, "Asia/Shanghai");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value?.toISOString(), "2026-12-16T10:30:00.000Z");
});

test("非法/超范围日期返回 false", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  assert.equal(parseDueAt("not-a-date", now, DEFAULT_TZ).ok, false);
  assert.equal(parseDueAt("2035-01-01", now, DEFAULT_TZ).ok, false);
  assert.deepEqual(parseDueAt(null, now, DEFAULT_TZ), { ok: true, value: null });
});

test("无偏移 datetime 按 tz 本地时间解释（Asia/Shanghai）", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = parseDueAt("2026-12-16T10:00", now, "Asia/Shanghai");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value?.toISOString(), "2026-12-16T02:00:00.000Z");
  // 小写 t / 带秒的写法同样按 tz 本地时间解释（V8 也接受这些形式）
  const r2 = parseDueAt("2026-12-16t10:00:30", now, "Asia/Shanghai");
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.value?.toISOString(), "2026-12-16T02:00:30.000Z");
});

test("无偏移 datetime 按 tz 本地时间解释（UTC，证明与宿主时区无关）", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = parseDueAt("2026-12-16T10:00", now, "UTC");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value?.toISOString(), "2026-12-16T10:00:00.000Z");
});

test("不存在的日历日期返回 false", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  assert.equal(parseDueAt("2026-02-30", now, "Asia/Shanghai").ok, false);
  assert.equal(parseDueAt("2026-13-01", now, "Asia/Shanghai").ok, false);
  assert.equal(parseDueAt("2026-02-30T10:00", now, "Asia/Shanghai").ok, false);
});

test("today 区间是本地 00:00 到次日 00:00", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = dueRange("today", now, "Asia/Shanghai");
  assert.equal(r.gte?.toISOString(), "2026-12-11T16:00:00.000Z");
  assert.equal(r.lt?.toISOString(), "2026-12-12T16:00:00.000Z");
});

test("overdue 上限是今天 00:00", () => {
  const now = new Date("2026-12-12T02:00:00Z");
  const r = dueRange("overdue", now, "Asia/Shanghai");
  assert.equal(r.gte, null);
  assert.equal(r.lt?.toISOString(), "2026-12-11T16:00:00.000Z");
});

test("week 区间从今天到下周一共", () => {
  const now = new Date("2026-12-12T02:00:00Z"); // 周六 10:00 +08
  const r = dueRange("week", now, "Asia/Shanghai");
  assert.equal(r.gte?.toISOString(), "2026-12-11T16:00:00.000Z");
  assert.equal(r.lt?.toISOString(), "2026-12-13T16:00:00.000Z");
});

test("时区校验与上海时区换算", () => {
  assert.equal(isValidTimeZone("Asia/Shanghai"), true);
  assert.equal(isValidTimeZone("Nope/Nowhere"), false);
  assert.equal(zonedLocalToUtc(2026, 12, 16, 9, "Asia/Shanghai").toISOString(), "2026-12-16T01:00:00.000Z");
});
