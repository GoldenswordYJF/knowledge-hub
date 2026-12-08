import { randomUUID } from "node:crypto";
import {
  ALGORITHM,
  PRECISION,
  TOKEN_BYTES,
  type StsMeta,
  encodeRequest,
  encodeTextsRequest,
  decodeResponse,
  sha256,
} from "./sts-protocol";

/** STS sidecar 客户端配置；`fetchImpl` 仅供测试注入。 */
export type StsClientConfig = {
  baseUrl: string;
  model: string;
  revision: string;
  tokenizerHash: string;
  providerId: string;
  dim: number;
  queryTokens: number;
  documentTokens: number;
  queryTimeoutMs?: number;
  scoreTimeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type StsQueryResult = { tokenBytes: Buffer; tokenCount: number; tokenSha256: string };

type StsDoc = { chunkId: string; tokenCount: number; tokenBytes: Buffer };

function baseMeta(cfg: StsClientConfig, kind: StsMeta["kind"], requestId: string): Omit<StsMeta, "identity"> {
  return {
    v: 1,
    kind,
    requestId,
    providerId: cfg.providerId,
    model: cfg.model,
    revision: cfg.revision,
    dim: cfg.dim as 128,
    precision: PRECISION,
    tokenizerHash: cfg.tokenizerHash,
    algorithm: ALGORITHM,
  };
}

async function post(
  cfg: StsClientConfig,
  path: string,
  body: Buffer,
  timeoutMs?: number,
): Promise<Buffer> {
  const ctrl = timeoutMs ? new AbortController() : undefined;
  const timer = ctrl ? setTimeout(() => ctrl.abort(new DOMException("STS timeout", "TimeoutError")), timeoutMs) : undefined;
  try {
    const res = await (cfg.fetchImpl ?? fetch)(`${cfg.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      // Buffer 底层可能是 pool 视图（byteOffset>0）；按真实长度切出 ArrayBuffer，
      // 只发 body.length 字节，且 ArrayBuffer 是 BodyInit 接受的类型。
      body: body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer,
      signal: ctrl?.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`STS HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    return Buffer.from(await res.arrayBuffer());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 查询文本 → query token bytes（float16-le）。侧车异常/超时抛出，由调用方降级。 */
export async function stsQuery(text: string, cfg: StsClientConfig): Promise<StsQueryResult> {
  const body = encodeRequest(
    { ...baseMeta(cfg, "query", randomUUID()), queryMaxTokens: cfg.queryTokens as 32 },
    text,
  );
  const { meta, payload } = decodeResponse(await post(cfg, "/sts/query", body, cfg.queryTimeoutMs));
  if (meta.kind === "error") throw new Error(`STS query error: ${(meta.error as { message: string }).message}`);
  return { tokenBytes: payload, tokenCount: meta.tokenCount as number, tokenSha256: meta.tokenSha256 as string };
}

/**
 * query token bytes + 文档 token bytes → 每条文档的 maxsim 分数。
 * 返回数组与传入 `docs` 顺序一致（内部按 chunkId 排序发请求后映射回原序）。
 */
export async function stsScore(queryBytes: Buffer, docs: StsDoc[], cfg: StsClientConfig): Promise<number[]> {
  if (docs.length === 0) return [];
  const order = docs
    .map((d, i) => i)
    .sort((a, b) => {
      const da = docs[a]!;
      const db = docs[b]!;
      return da.chunkId < db.chunkId ? -1 : da.chunkId > db.chunkId ? 1 : 0;
    });
  const sorted = order.map((i) => docs[i]!);
  const documents = sorted.map((d) => ({
    chunkId: d.chunkId,
    tokenCount: d.tokenCount,
    contentSha256: sha256(d.tokenBytes),
  }));
  const payload = Buffer.concat([queryBytes, ...sorted.map((d) => d.tokenBytes)]);
  const body = encodeRequest(
    {
      ...baseMeta(cfg, "score", randomUUID()),
      queryTokenCount: queryBytes.length / TOKEN_BYTES,
      querySha256: sha256(queryBytes),
      documents,
    },
    payload,
  );
  const { meta, payload: respPayload } = decodeResponse(await post(cfg, "/sts/score", body, cfg.scoreTimeoutMs));
  if (meta.kind === "error") throw new Error(`STS score error: ${(meta.error as { message: string }).message}`);
  const count = respPayload.length / 4;
  const scores = new Array<number>(count);
  for (let i = 0; i < count; i++) scores[i] = respPayload.readFloatLE(i * 4);
  const out = new Array<number>(docs.length);
  for (let i = 0; i < sorted.length; i++) out[order[i]!] = scores[i]!;
  return out;
}

/**
 * 文档文本 → 每条文档的 token bytes（float16-le）。返回与输入顺序一致。
 * 单批上限 128 条（协议 maxDocuments），由调用方切批。
 */
export async function stsEncode(
  texts: string[],
  cfg: StsClientConfig,
  timeoutMs?: number,
): Promise<{ tokenBytes: Buffer; tokenCount: number }[]> {
  if (texts.length === 0) return [];
  const body = encodeTextsRequest(
    {
      ...baseMeta(cfg, "encode", randomUUID()),
      maxDocuments: texts.length,
      maxDocumentTokens: cfg.documentTokens as 512,
    },
    texts,
  );
  const { meta, payload } = decodeResponse(await post(cfg, "/sts/encode", body, timeoutMs));
  if (meta.kind === "error") throw new Error(`STS encode error: ${(meta.error as { message: string }).message}`);
  const documents = meta.documents as { textIndex: number; tokenCount: number }[];
  const out: { tokenBytes: Buffer; tokenCount: number }[] = new Array(texts.length);
  let offset = 0;
  for (const doc of documents) {
    const len = doc.tokenCount * TOKEN_BYTES;
    out[doc.textIndex] = { tokenBytes: payload.subarray(offset, offset + len).slice(), tokenCount: doc.tokenCount };
    offset += len;
  }
  return out;
}
