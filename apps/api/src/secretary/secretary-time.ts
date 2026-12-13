export const DEFAULT_TZ = "Asia/Shanghai";
const DAY_MS = 86_400_000;
const RANGE_MS = 2 * 366 * DAY_MS;

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function localParts(at: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: num("year"), m: num("month"), d: num("day"), h: num("hour") % 24, min: num("minute"), s: num("second") };
}

export function tzOffsetMs(at: Date, tz: string): number {
  const p = localParts(at, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - at.getTime();
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

/** 拒绝 2026-02-30 / 2026-13-01 这类不存在的日历日期（Date.UTC 会静默进位）。 */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

/** setUTCFullYear 避免 Date.UTC 把 0–99 年映射到 1900+。 */
function utcFromParts(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): number {
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  at.setUTCHours(hour, minute, second, ms);
  return at.getTime();
}

function zonedLocalToUtcPrecise(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  milli: number,
  tz: string,
): Date {
  const guess = utcFromParts(year, month, day, hour, minute, second, milli);
  let ms = guess - tzOffsetMs(new Date(guess), tz);
  ms = guess - tzOffsetMs(new Date(ms), tz);
  return new Date(ms);
}

export function zonedLocalToUtc(y: number, m: number, d: number, hour: number, tz: string): Date {
  return zonedLocalToUtcPrecise(y, m, d, hour, 0, 0, 0, tz);
}

function localDayStart(at: Date, tz: string): Date {
  const p = localParts(at, tz);
  return zonedLocalToUtc(p.y, p.m, p.d, 0, tz);
}

function addLocalDays(at: Date, days: number, tz: string): Date {
  const p = localParts(at, tz);
  const shifted = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return zonedLocalToUtc(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate(), 0, tz);
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// 无时区标记的本地时间（YYYY-MM-DDTHH:mm[:ss[.SSS]]）：按 tz 解释，而不是宿主时区。
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

export function parseDueAt(raw: unknown, now: Date, tz: string): { ok: true; value: Date | null } | { ok: false } {
  if (raw === null || raw === undefined || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false };
  const text = raw.trim();
  const dateOnly = DATE_ONLY_RE.exec(text);
  const localDateTime = LOCAL_DATETIME_RE.exec(text);

  let value: Date;
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isRealCalendarDate(year, month, day)) return { ok: false };
    value = zonedLocalToUtc(year, month, day, 9, tz);
  } else if (localDateTime) {
    const year = Number(localDateTime[1]);
    const month = Number(localDateTime[2]);
    const day = Number(localDateTime[3]);
    const hour = Number(localDateTime[4]);
    const minute = Number(localDateTime[5]);
    const second = Number(localDateTime[6] ?? "0");
    const milli = Number((localDateTime[7] ?? "0").padEnd(3, "0"));
    if (!isRealCalendarDate(year, month, day)) return { ok: false };
    if (hour > 23 || minute > 59 || second > 59) return { ok: false };
    value = zonedLocalToUtcPrecise(year, month, day, hour, minute, second, milli, tz);
  } else {
    // 带 Z / ±HH:MM 偏移的输入交给 Date 自行按偏移解析。
    value = new Date(text);
  }
  if (Number.isNaN(value.getTime())) return { ok: false };
  if (Math.abs(value.getTime() - now.getTime()) > RANGE_MS) return { ok: false };
  return { ok: true, value };
}

export function dueRange(bucket: "overdue" | "today" | "week", now: Date, tz: string): { gte: Date | null; lt: Date | null } {
  const today = localDayStart(now, tz);
  if (bucket === "overdue") return { gte: null, lt: today };
  if (bucket === "today") return { gte: today, lt: addLocalDays(today, 1, tz) };
  const wdText = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(now);
  const wd = ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as Record<string, number>)[wdText] ?? 1;
  return { gte: today, lt: addLocalDays(today, 8 - wd, tz) };
}
