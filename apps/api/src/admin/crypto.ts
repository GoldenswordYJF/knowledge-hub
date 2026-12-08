import crypto from "node:crypto";
import { env } from "../config/env";

// api_key_enc 列：AES-256-GCM，密钥由 APP_SECRET 派生。格式 v1:iv:tag:ct（base64）。
const KEY = crypto.createHash("sha256").update(env.session.secret).digest();

export function encryptKey(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ct.toString("base64")}`;
}

export function decryptKey(stored: string): string {
  const [ver, ivB64, tagB64, ctB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !ctB64) throw new Error("api_key_enc 格式无效");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}