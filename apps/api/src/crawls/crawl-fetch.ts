import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { gunzipSync } from "node:zlib";
import { CrawlTerminalError, resolveTarget, type ResolvedTarget } from "./crawl-url";

export interface CrawlFetchOptions {
  whitelist: string[];
  allowPrivate: boolean;
  timeoutMs: number;
  maxRedirects: number;
  maxBytes: number;
}

export interface CrawledPage {
  requestedUrl: string;
  finalUrl: string;
  raw: Buffer;
  html: string;
  sha256: string;
  contentType: string;
}

interface HopResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

// 常见站点（如微信公众号）对爬虫 UA 直接返回「环境异常」验证页，改用普通浏览器标识。
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function requestOnce(
  target: ResolvedTarget,
  timeoutMs: number,
  maxBytes: number,
  extraHeaders: Record<string, string> = {},
): Promise<HopResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const pinned = ((_host: string, opts: unknown, cb: (...args: unknown[]) => void) => {
      // Node 20+ 的 autoSelectFamily 会以 {all:true} 调用 lookup，回调形态随之不同；
      // 只回单个地址会被当成 undefined 解析，报 "Invalid IP address"。
      if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
        cb(null, [{ address: target.address, family: target.family }]);
      } else {
        cb(null, target.address, target.family);
      }
    }) as unknown as LookupFunction;

    const req = (isHttps ? https : http).request(
      {
        method: "GET",
        host: target.url.hostname,
        port: target.url.port || (isHttps ? 443 : 80),
        path: `${target.url.pathname}${target.url.search}`,
        headers: {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.6",
          "accept-encoding": "identity",
          "user-agent": USER_AGENT,
          ...extraHeaders,
        },
        // TLS 仍按原主机名校验证书；连接却只落到已校验的那个 IP。
        servername: target.url.hostname,
        lookup: pinned,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new CrawlTerminalError("CRAWL_TOO_LARGE", `响应超过 ${maxBytes} 字节上限`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", (e) => reject(e));
      },
    );

    const timer = setTimeout(() => req.destroy(new Error("CRAWL_TIMEOUT")), timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (err) => reject(err instanceof CrawlTerminalError ? err : new Error(`CRAWL_NETWORK: ${err.message}`)));
    req.end();
  });
}

/**
 * 正文页请求 gzip：微信长文不压缩约 3.9 MB，实测 60 s 仍取不完；压缩后约 0.9 MB / 8 s。
 * 解压输出仍受 maxBytes 约束，防压缩炸弹。
 */
function gunzipPage(body: Buffer, headers: http.IncomingHttpHeaders, maxBytes: number): Buffer {
  const enc = String(headers["content-encoding"] ?? "").toLowerCase().trim();
  if (enc !== "gzip" && enc !== "x-gzip") return body;
  try {
    return gunzipSync(body, { maxOutputLength: maxBytes });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new CrawlTerminalError("CRAWL_TOO_LARGE", `解压后超过 ${maxBytes} 字节上限`);
    }
    throw new Error("CRAWL_NETWORK: gzip 解压失败");
  }
}

function decodeBody(body: Buffer, contentType: string): string {
  let label = /charset\s*=\s*"?([\w-]+)/i.exec(contentType)?.[1];
  if (!label) {
    const head = body.subarray(0, 4096).toString("latin1");
    label =
      /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
      /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder((label ?? "utf-8").toLowerCase()).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

/**
 * 安全抓取：每一跳都重新做白名单 + DNS/私网校验，请求钉住已校验 IP。
 * 3xx 手动跟；408/429/5xx 与网络错误按普通异常抛出，交给队列 5s/30s/120s 重试；
 * 其余失败是终态，重试也不会变好。
 */
export async function fetchPage(input: string, opts: CrawlFetchOptions): Promise<CrawledPage> {
  let current = input.trim();
  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    const target = await resolveTarget(current, opts.whitelist, opts.allowPrivate);
    const res = await requestOnce(target, opts.timeoutMs, opts.maxBytes, {
      "accept-encoding": "gzip",
    });

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === opts.maxRedirects) {
        throw new CrawlTerminalError("CRAWL_TOO_MANY_REDIRECTS", `重定向超过 ${opts.maxRedirects} 次`);
      }
      current = new URL(res.headers.location, target.url).toString();
      continue;
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new Error(`抓取失败：HTTP ${res.status}（将重试）`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new CrawlTerminalError("CRAWL_HTTP_STATUS", `抓取失败：HTTP ${res.status}`);
    }
    const contentType = String(res.headers["content-type"] ?? "");
    if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      throw new CrawlTerminalError("CRAWL_UNSUPPORTED_CONTENT", `不支持的内容类型：${contentType || "未知"}`);
    }
    const body = gunzipPage(res.body, res.headers, opts.maxBytes);
    if (!body.length) throw new CrawlTerminalError("CRAWL_EMPTY", "页面内容为空");

    return {
      requestedUrl: input,
      finalUrl: target.url.toString(),
      raw: body,
      html: decodeBody(body, contentType),
      sha256: createHash("sha256").update(body).digest("hex"),
      contentType,
    };
  }
  throw new CrawlTerminalError("CRAWL_TOO_MANY_REDIRECTS", "重定向次数过多");
}

export interface ImageFetchOptions {
  timeoutMs: number;
  maxRedirects: number;
  maxBytes: number;
  /** 部分图床校验来源页，带上正文页地址更容易取到原图。 */
  referer?: string;
  /** 仅供离线夹具探针（KH_CRAWL_ALLOW_PRIVATE=1）；生产恒为 false。 */
  allowPrivate?: boolean;
}

/**
 * 正文插图下载：图片常挂在第三方图床（不在抓取白名单里），所以只做
 * 「公网地址 + 每跳 DNS/私网校验 + 钉住 IP」的门禁，不套用页面白名单。
 */
export async function fetchImage(
  input: string,
  opts: ImageFetchOptions,
): Promise<{ raw: Buffer; contentType: string; finalUrl: string }> {
  let current = input.trim();
  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    let host: string;
    try {
      host = new URL(current).hostname;
    } catch {
      throw new CrawlTerminalError("CRAWL_BAD_URL", "图片地址格式不正确");
    }
    const target = await resolveTarget(current, [host], opts.allowPrivate ?? false);
    const res = await requestOnce(target, opts.timeoutMs, opts.maxBytes, {
      accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8",
      ...(opts.referer ? { referer: opts.referer } : {}),
    });

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === opts.maxRedirects) {
        throw new CrawlTerminalError("CRAWL_TOO_MANY_REDIRECTS", `图片重定向超过 ${opts.maxRedirects} 次`);
      }
      current = new URL(res.headers.location, target.url).toString();
      continue;
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new Error(`图片抓取失败：HTTP ${res.status}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new CrawlTerminalError("CRAWL_HTTP_STATUS", `图片抓取失败：HTTP ${res.status}`);
    }
    const contentType = String(res.headers["content-type"] ?? "");
    if (!/^image\//i.test(contentType)) {
      throw new CrawlTerminalError("CRAWL_UNSUPPORTED_CONTENT", `不是图片：${contentType || "未知类型"}`);
    }
    if (!res.body.length) throw new CrawlTerminalError("CRAWL_EMPTY", "图片内容为空");
    return { raw: res.body, contentType, finalUrl: target.url.toString() };
  }
  throw new CrawlTerminalError("CRAWL_TOO_MANY_REDIRECTS", "图片重定向次数过多");
}