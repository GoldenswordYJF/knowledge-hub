import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** 重试也不会变好的抓取错误（URL 非法、非白名单、私网、内容类型不支持、正文为空）。 */
export class CrawlTerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CrawlTerminalError";
  }
}

export interface ResolvedTarget {
  url: URL;
  address: string;
  family: number;
}

/** 白名单条目容错：允许粘贴 `https://Example.com/path`、`*.example.com` 或带端口。 */
export function normalizeHostEntry(entry: string): string {
  let s = entry.trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split("/")[0]!.split("?")[0]!.split("#")[0]!;
  s = s.replace(/:\d+$/, "");
  s = s.replace(/^\*\./, "").replace(/^\./, "");
  return s.replace(/\.$/, "");
}

/** 命中规则：完全相等或子域。空白名单由调用方先行拒绝。 */
export function isHostWhitelisted(host: string, whitelist: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return whitelist.some((raw) => {
    const entry = normalizeHostEntry(raw);
    return !!entry && (h === entry || h.endsWith(`.${entry}`));
  });
}

function isPrivateV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return a >= 224;
}

/** 设计 01 §SSRF：环回、私网、链路本地、ULA、组播与未指定地址一律拒绝。 */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateV4(ip);
  if (version !== 6) return true;
  const s = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return isPrivateV4(mapped[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (s === "::" || s === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(s)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(s)) return true;
  return s.startsWith("ff");
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

/**
 * 提交时与抓取每一跳都调用：先过白名单，再解析 DNS 并逐地址校验私网，
 * 返回**已校验的 IP**供请求钉住，避免解析后二次解析造成 DNS rebinding。
 */
export async function resolveTarget(
  input: string | URL,
  whitelist: string[],
  allowPrivate: boolean,
): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.toString()) : new URL(input.trim());
  } catch {
    throw new CrawlTerminalError("CRAWL_BAD_URL", "链接格式不正确");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CrawlTerminalError("CRAWL_BAD_URL", "只支持 http/https 链接");
  }
  if (url.username || url.password) {
    throw new CrawlTerminalError("CRAWL_BAD_URL", "链接不能携带用户名或密码");
  }
  const host = hostOf(url);
  if (!isHostWhitelisted(host, whitelist)) {
    throw new CrawlTerminalError("CRAWL_HOST_NOT_ALLOWED", `域名不在抓取白名单：${host}`);
  }

  if (isIP(host)) {
    const family = isIP(host);
    if (!allowPrivate && isPrivateAddress(host)) {
      throw new CrawlTerminalError("CRAWL_PRIVATE_ADDRESS", "禁止抓取环回或内网地址");
    }
    return { url, address: host, family };
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new CrawlTerminalError("CRAWL_DNS_FAILED", `域名解析失败：${host}`);
  }
  if (!addresses.length) throw new CrawlTerminalError("CRAWL_DNS_FAILED", `域名解析失败：${host}`);
  if (!allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) {
    throw new CrawlTerminalError("CRAWL_PRIVATE_ADDRESS", "域名解析到环回或内网地址，已拒绝");
  }
  return { url, address: addresses[0]!.address, family: addresses[0]!.family };
}