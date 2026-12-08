import { createHash, randomBytes } from "node:crypto";

/** 会话/CSRF 令牌：32 字节随机 hex。 */
export function newToken(): string {
  return randomBytes(32).toString("hex");
}

/** 仅存哈希：库中不保存明文令牌（sessions.token_hash / invites.token_hash）。 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const SESSION_COOKIE = process.env.SESSION_COOKIE_NAME || "kh_session";
export const CSRF_COOKIE = "kh_csrf";
export const CSRF_HEADER = "x-csrf-token";
