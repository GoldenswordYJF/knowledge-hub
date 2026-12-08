import crypto from "node:crypto";

/** APP_SECRET 同根派生，info 域分离（cursor/push-token 等各用各的 info，互不通用）。 */
export function hkdfSha256(secret: string, info: string, length = 32): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", secret, "", info, length));
}