import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { ObjectMissingError, type StoragePort } from "./storage.port";

/**
 * S3 兼容对象存储驱动（MinIO / 任意 S3 endpoint）。
 * 只依赖 node:crypto + fetch，自带 AWS SigV4 签名，不引入 SDK，避免额外运行时依赖。
 */
export type S3Config = {
  /** host:port，不带 scheme，例：127.0.0.1:9000 */
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  useSsl: boolean;
  region: string;
  /** 预签名基址（内外网双地址）：缺省回落 endpoint。APP 在公网，签名 URL 须用公网可达地址。 */
  publicEndpoint?: string;
  publicUseSsl?: boolean;
};

const EMPTY_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const TIMEOUT_MS = 15_000;

export class S3Storage implements StoragePort {
  readonly resumable = true;
  private readonly cfg: S3Config;
  private readonly host: string;
  private readonly scheme: string;
  private readonly publicHost: string;
  private readonly publicScheme: string;
  /** 签名时间可注入，便于用固定时间戳与独立实现逐字节对拍。 */
  private readonly now: () => Date;

  constructor(cfg: S3Config, now: () => Date = () => new Date()) {
    if (!cfg.secretKey) throw new Error("STORAGE_DRIVER=minio 需要 MINIO_SECRET_KEY");
    if (!/^[^/]+:\d+$/.test(cfg.endpoint)) throw new Error(`MINIO_ENDPOINT 需为 host:port，当前 ${cfg.endpoint}`);
    if (cfg.publicEndpoint && !/^[^/]+:\d+$/.test(cfg.publicEndpoint)) {
      throw new Error(`MINIO_PUBLIC_ENDPOINT 需为 host:port，当前 ${cfg.publicEndpoint}`);
    }
    this.cfg = cfg;
    this.host = cfg.endpoint;
    this.scheme = cfg.useSsl ? "https" : "http";
    this.publicHost = cfg.publicEndpoint ?? cfg.endpoint;
    this.publicScheme = (cfg.publicUseSsl ?? cfg.useSsl) ? "https" : "http";
    this.now = now;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const res = await this.request("PUT", key, body);
    if (!res.ok) throw await failure("PUT", key, res);
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.request("GET", key);
    if (res.status === 404) throw new ObjectMissingError(key);
    if (!res.ok) throw await failure("GET", key, res);
    return Buffer.from(await res.arrayBuffer());
  }

  /** 删除键；S3 对不存在的键也返回成功，与 fs 驱动的 `rm force` 语义一致。 */
  async remove(key: string): Promise<void> {
    const res = await this.request("DELETE", key);
    if (!res.ok && res.status !== 404) throw await failure("DELETE", key, res);
  }

  async stat(key: string): Promise<{ size: number }> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) throw new ObjectMissingError(key);
    if (!res.ok) throw await failure("HEAD", key, res);
    const len = res.headers.get("content-length");
    if (len === null) throw new Error(`S3 HEAD 无 content-length key=${key}`);
    return { size: Number(len) };
  }

  async getStream(key: string, opts?: { start?: number; end?: number }): Promise<Readable> {
    const extra: Record<string, string> = {};
    if (opts?.start !== undefined || opts?.end !== undefined) {
      extra.range = `bytes=${opts?.start ?? 0}-${opts?.end ?? ""}`;
    }
    // 超时只约束到响应头：大文件 body 流式传输不受 15s 总时限约束。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.request("GET", key, undefined, extra, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 404) throw new ObjectMissingError(key);
    if (!res.ok) throw await failure("GET", key, res);
    if (!res.body) throw new Error(`S3 GET 无响应体 key=${key}`);
    return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  }

  /**
   * PUT 预签名 URL（SigV4 query 认证）。载荷哈希用 UNSIGNED-PAYLOAD（S3 预签名 PUT 惯例），
   * 仅 host 进 SignedHeaders；分片号/uploadId 作子资源进 canonical query。基址用公网端点。
   */
  presignPut(key: string, expiresSec: number, opts?: { uploadId?: string; partNumber?: number }): string {
    const canonicalUri = this.urlPath(key);
    const amzDate = utcStamp(this.now());
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const params: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.cfg.accessKey}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(expiresSec),
      "X-Amz-SignedHeaders": "host",
    };
    if (opts?.uploadId !== undefined) params.uploadId = opts.uploadId;
    if (opts?.partNumber !== undefined) params.partNumber = String(opts.partNumber);
    const cq = canonicalQuery(params);
    const canonicalRequest = [
      "PUT",
      canonicalUri,
      cq,
      `host:${this.publicHost}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const signingKey = deriveSigningKey(this.cfg.secretKey, dateStamp, this.cfg.region);
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
    return `${this.publicScheme}://${this.publicHost}${canonicalUri}?${cq}&X-Amz-Signature=${signature}`;
  }

  async createMultipart(key: string): Promise<{ uploadId: string }> {
    const res = await this.request("POST", key, undefined, {}, undefined, "uploads=");
    if (!res.ok) throw await failure("CreateMultipart", key, res);
    const uploadId = tagValue(await res.text(), "UploadId");
    if (!uploadId) throw new Error(`S3 CreateMultipart 无 UploadId key=${key}`);
    return { uploadId };
  }

  async completeMultipart(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
    const xml =
      `<CompleteMultipartUpload>` +
      parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`).join("") +
      `</CompleteMultipartUpload>`;
    const res = await this.request(
      "POST", key, Buffer.from(xml), { "content-type": "application/xml" }, undefined,
      `uploadId=${rfc3986(uploadId)}`,
    );
    if (!res.ok) throw await failure("CompleteMultipart", key, res);
    const text = await res.text();
    if (text.includes("<Error>")) throw new Error(`S3 CompleteMultipart 错误 key=${key} ${text.slice(0, 200)}`);
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    const res = await this.request("DELETE", key, undefined, {}, undefined, `uploadId=${rfc3986(uploadId)}`);
    if (!res.ok && res.status !== 404) throw await failure("AbortMultipart", key, res);
  }

  async listParts(key: string, uploadId: string): Promise<{ partNumber: number; etag: string; size: number }[]> {
    const res = await this.request("GET", key, undefined, {}, undefined, `uploadId=${rfc3986(uploadId)}`);
    if (!res.ok) throw await failure("ListParts", key, res);
    const xml = await res.text();
    const out: { partNumber: number; etag: string; size: number }[] = [];
    const re = /<Part>([\s\S]*?)<\/Part>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
      const block = m[1]!;
      out.push({
        partNumber: Number(tagValue(block, "PartNumber")),
        etag: (tagValue(block, "ETag") ?? "").replace(/^"|"$/g, ""),
        size: Number(tagValue(block, "Size")),
      });
    }
    return out;
  }

  /** CopyObject：x-amz-copy-source 指向源键（path-style，逐段编码），头进 SigV4 签名。 */
  async copy(srcKey: string, dstKey: string): Promise<void> {
    const src = assertSafeKey(srcKey).split("/").map((seg) => encodeURIComponent(seg)).join("/");
    const res = await this.request("PUT", dstKey, undefined, { "x-amz-copy-source": `/${this.cfg.bucket}/${src}` });
    if (!res.ok) throw await failure("CopyObject", dstKey, res);
    const text = await res.text();
    if (text.includes("<Error>")) throw new Error(`S3 CopyObject 错误 dst=${dstKey} ${text.slice(0, 200)}`);
  }

  /** path-style：/{bucket}/{key}。key 已按内容 sha256 分层，逐段编码后保留分隔斜杠。 */
  private urlPath(key: string): string {
    const checked = assertSafeKey(key);
    return `/${this.cfg.bucket}/${checked
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/")}`;
  }

  private request(
    method: string,
    key: string,
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
    query = "",
  ): Promise<Response> {
    const canonicalUri = this.urlPath(key);
    const payloadHash = body ? createHash("sha256").update(body).digest("hex") : EMPTY_SHA256;
    const headers = signedHeaders(this.cfg, method, canonicalUri, payloadHash, this.now(), extraHeaders, query);
    if (body) {
      headers["content-length"] = String(body.byteLength);
      if (!headers["content-type"]) headers["content-type"] = "application/octet-stream";
    }
    return fetch(`${this.scheme}://${this.host}${canonicalUri}${query ? `?${query}` : ""}`, {
      method,
      headers,
      body: body as unknown as RequestInit["body"],
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  }
}

/** 键来自 sha256 派生，出现穿越片段即视为非法调用。 */
function assertSafeKey(key: string): string {
  if (!key || key.startsWith("/") || key.includes("..") || key.includes("\\")) {
    throw new Error(`非法对象键: ${key}`);
  }
  return key;
}

async function failure(op: string, key: string, res: Response): Promise<Error> {
  const text = (await res.text().catch(() => "")).slice(0, 300);
  return new Error(`S3 ${op} 失败 key=${key} status=${res.status} ${text}`);
}

/** AWS Signature V4（S3 用 UNSIGNED 之外的完整载荷哈希，MinIO 与 AWS 同一套算法）。 */
export function signedHeaders(
  cfg: S3Config,
  method: string,
  canonicalUri: string,
  payloadHash: string,
  now: Date,
  extraHeaders: Record<string, string> = {},
  query = "",
): Record<string, string> {
  const amzDate = utcStamp(now);
  const dateStamp = amzDate.slice(0, 8);
  const all: Record<string, string> = {
    host: cfg.endpoint,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...extraHeaders,
  };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${all[n]}\n`).join("");
  const signedHeaderNames = names.join(";");
  const canonicalRequest = [
    method,
    canonicalUri,
    query,
    canonicalHeaders,
    signedHeaderNames,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = deriveSigningKey(cfg.secretKey, dateStamp, cfg.region);
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaderNames}, Signature=${signature}`,
  };
}

/** SigV4 派生密钥：secret → date → region → service → 终止串，逐层 HMAC。 */
function deriveSigningKey(secret: string, dateStamp: string, region: string): Buffer {
  let key: Buffer | string = `AWS4${secret}`;
  for (const part of [dateStamp, region, "s3", "aws4_request"]) {
    key = createHmac("sha256", key).update(part).digest();
  }
  return typeof key === "string" ? Buffer.from(key) : key;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** 形如 20261122T091530Z。 */
function utcStamp(d: Date): string {
  return d.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/** RFC3986 编码：encodeURIComponent 不编码 !'()*，SigV4 要求逐字符百分号编码。 */
function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** canonical query：键排序后逐键值 RFC3986 编码（空值形如 uploads=）。 */
function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${rfc3986(k)}=${rfc3986(params[k]!)}`)
    .join("&");
}

/** 取 XML 标签文本值并解码基本实体；S3 响应均为无属性简单标签。 */
function tagValue(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  if (!m) return null;
  return m[1]!
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
