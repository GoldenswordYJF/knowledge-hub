import crypto from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { env } from "../config/env";
import { hkdfSha256 } from "./hkdf";

// 签名不透明游标（M2-A A.1，契约 04 §5.1）：base64url(JSON) + "." + base64url(HMAC)。
// 密钥由 APP_SECRET 经 HKDF 派生（info="kh-cursor-v1"），与其他派生用途域分离。
const SECRET = hkdfSha256(env.session.secret, "kh-cursor-v1");

export type CursorDir = "asc" | "desc";
export type CursorKey = Record<string, string | number>;

type Payload = { v: 1; u: string; f: string; s: string; k: CursorKey; d: CursorDir; t: number };

/** 过滤条件规范化哈希：键排序后 JSON 再 SHA256 取前 16 hex，换过滤即游标失效。 */
export function filtersHash(filters: Record<string, unknown>): string {
  const keys = Object.keys(filters).sort();
  const norm = JSON.stringify(filters, keys);
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

export function encodeCursor(p: { u: string; f: string; s: string; k: CursorKey; d: CursorDir }): string {
  const body = Buffer.from(JSON.stringify({ v: 1, t: Date.now(), ...p } satisfies Payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

/** 校验签名/版本/用户/过滤/端点/方向，任一不符 400 VALIDATION_ERROR（不回退 offset）。 */
export function decodeCursor(
  token: string,
  expect: { u: string; f: string; s: string; d: CursorDir },
  keys: string[],
): CursorKey {
  return decodeCursorMeta(token, expect, keys).k;
}

/** 同 decodeCursor，另返回签发时刻 t（sync 游标 30 天过期判定用，A.5）。 */
export function decodeCursorMeta(
  token: string,
  expect: { u: string; f: string; s: string; d: CursorDir },
  keys: string[],
): { k: CursorKey; t: number } {
  const bad = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "游标无效或已失效" });
  const dot = token.lastIndexOf(".");
  if (dot <= 0) throw bad();
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const want = crypto.createHmac("sha256", SECRET).update(body).digest();
  let got: Buffer;
  try {
    got = Buffer.from(sig, "base64url");
  } catch {
    throw bad();
  }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw bad();
  let p: Payload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
  } catch {
    throw bad();
  }
  if (p.v !== 1 || p.u !== expect.u || p.f !== expect.f || p.s !== expect.s || p.d !== expect.d) throw bad();
  if (!p.k || typeof p.k !== "object" || keys.some((k) => p.k[k] === undefined || p.k[k] === null)) throw bad();
  if (!Number.isFinite(p.t)) throw bad();
  return { k: p.k, t: p.t };
}

export function clampLimit(raw: unknown, def = 20, max = 100): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

/** 取 limit+1 行判 hasMore；hasMore=false ⇒ nextCursor=null。 */
export function envelope<T>(rows: T[], limit: number, make: (last: T) => string) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? make(items[items.length - 1]!) : null, hasMore };
}