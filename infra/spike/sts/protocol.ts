import { createHash } from "node:crypto";

export const MAGIC = Buffer.from("KHSTS001", "ascii");
export const RESPONSE_MAGIC = Buffer.from("KHRES001", "ascii");
export const MAX_BODY = 64 * 1024 * 1024;
export const MAX_HEADER = 1024 * 1024;
export const DIM = 128;
export const QUERY_TOKENS = 32;
export const DOCUMENT_TOKENS = 512;
export const TOKEN_BYTES = DIM * 2;
export const ALGORITHM = "maxsim-v1";
export const PRECISION = "float16-le";

export type StsKind = "query" | "encode" | "score";
export type DocumentMeta = { chunkId: string; tokenCount: number; contentSha256: string };
export type StsMeta = {
  v: 1;
  kind: StsKind;
  requestId: string;
  providerId: string;
  model: string;
  revision: string;
  dim: 128;
  precision: typeof PRECISION;
  tokenizerHash: string;
  algorithm: typeof ALGORITHM;
  identity: string;
  queryMaxTokens?: 32;
  maxDocuments?: number;
  maxDocumentTokens?: 512;
  queryTokenCount?: number;
  querySha256?: string;
  documents?: DocumentMeta[];
};

export class ProtocolError extends Error {}

const float32Scratch = new Float32Array(1);
const uint32Scratch = new Uint32Array(float32Scratch.buffer);

function float32ToFloat16(value: number): number {
  float32Scratch[0] = value;
  const bits = uint32Scratch[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (exponent >= 31) return Number.NaN;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    const shifted = (mantissa | 0x800000) >>> (14 - exponent);
    const remainder = (mantissa | 0x800000) & ((1 << (14 - exponent)) - 1);
    const halfway = 1 << (13 - exponent);
    const rounded = shifted + (remainder > halfway || (remainder === halfway && (shifted & 1) === 1) ? 1 : 0);
    return sign | rounded;
  }
  const shifted = mantissa >>> 13;
  const remainder = mantissa & 0x1fff;
  let rounded = shifted + (remainder > 0x1000 || (remainder === 0x1000 && (shifted & 1) === 1) ? 1 : 0);
  let adjustedExponent = exponent;
  if (rounded === 0x400) {
    rounded = 0;
    adjustedExponent += 1;
    if (adjustedExponent >= 31) return Number.NaN;
  }
  return sign | (adjustedExponent << 10) | rounded;
}

function float16ToFloat32(value: number): number {
  const sign = (value & 0x8000) << 16;
  const exponent = (value >>> 10) & 0x1f;
  const mantissa = value & 0x3ff;
  if (exponent === 0) {
    if (mantissa === 0) {
      uint32Scratch[0] = sign;
      return float32Scratch[0]!;
    }
    let adjustedExponent = -14;
    let normalized = mantissa;
    while ((normalized & 0x400) === 0) {
      normalized <<= 1;
      adjustedExponent -= 1;
    }
    uint32Scratch[0] = sign | ((adjustedExponent + 127) << 23) | ((normalized & 0x3ff) << 13);
    return float32Scratch[0]!;
  }
  if (exponent === 31) {
    uint32Scratch[0] = sign | 0x7f800000 | (mantissa << 13);
    return float32Scratch[0]!;
  }
  uint32Scratch[0] = sign | ((exponent - 15 + 127) << 23) | (mantissa << 13);
  return float32Scratch[0]!;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTokenBytes(data: Uint8Array, tokenCount: number): void {
  if (!Number.isInteger(tokenCount) || tokenCount < 1 || tokenCount > DOCUMENT_TOKENS || data.length !== tokenCount * TOKEN_BYTES) {
    throw new ProtocolError("invalid stored tokens");
  }
  const buffer = Buffer.from(data);
  for (let i = 0; i < data.length; i += 2) {
    const bits = buffer.readUInt16LE(i);
    if ((bits & 0x7c00) === 0x7c00) throw new ProtocolError("non-finite stored token");
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  throw new ProtocolError("value is not canonical JSON");
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function identityOf(meta: Pick<StsMeta, "algorithm" | "dim" | "model" | "precision" | "providerId" | "revision" | "tokenizerHash">): string {
  return sha256(canonical({
    algorithm: meta.algorithm,
    dim: meta.dim,
    model: meta.model,
    precision: meta.precision,
    providerId: meta.providerId,
    revision: meta.revision,
    tokenizerHash: meta.tokenizerHash,
  }));
}

function integer(value: unknown, name: string, low: number, high: number): number {
  if (!Number.isInteger(value) || (value as number) < low || (value as number) > high) throw new ProtocolError(`invalid ${name}`);
  return value as number;
}

function string(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new ProtocolError(`invalid ${name}`);
  return value;
}

function hash(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new ProtocolError(`invalid ${name}`);
  return value;
}

function uuid(value: unknown, name: string): string {
  const text = string(value, name, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) throw new ProtocolError(`invalid ${name}`);
  return text;
}

function exactKeys(meta: Record<string, unknown>, expected: string[]): void {
  const actual = Object.keys(meta).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) throw new ProtocolError("metadata fields mismatch");
}

export function validateMeta(value: unknown): StsMeta {
  if (!isRecord(value)) throw new ProtocolError("metadata must be an object");
  const kind = value.kind;
  if (kind !== "query" && kind !== "encode" && kind !== "score") throw new ProtocolError("invalid kind");
  const common = ["v", "kind", "requestId", "providerId", "model", "revision", "dim", "precision", "tokenizerHash", "algorithm", "identity"];
  const specific = kind === "query" ? ["queryMaxTokens"] : kind === "encode" ? ["maxDocuments", "maxDocumentTokens"] : ["queryTokenCount", "querySha256", "documents"];
  exactKeys(value, [...common, ...specific]);
  if (value.v !== 1) throw new ProtocolError("unsupported version");
  string(value.requestId, "requestId", 128);
  uuid(value.providerId, "providerId");
  string(value.model, "model", 200);
  string(value.revision, "revision", 128);
  if (value.dim !== DIM) throw new ProtocolError("unsupported dimension");
  if (value.precision !== PRECISION || value.algorithm !== ALGORITHM) throw new ProtocolError("unsupported precision or algorithm");
  hash(value.tokenizerHash, "tokenizerHash");
  if (value.identity !== identityOf(value as Omit<StsMeta, "identity">)) throw new ProtocolError("identity mismatch");
  if (kind === "query") {
    if (value.queryMaxTokens !== QUERY_TOKENS) throw new ProtocolError("unsupported query token limit");
  } else if (kind === "encode") {
    integer(value.maxDocuments, "maxDocuments", 1, 128);
    if (value.maxDocumentTokens !== DOCUMENT_TOKENS) throw new ProtocolError("unsupported document token limit");
  } else {
    integer(value.queryTokenCount, "queryTokenCount", 1, QUERY_TOKENS);
    hash(value.querySha256, "querySha256");
    if (!Array.isArray(value.documents) || value.documents.length < 1 || value.documents.length > 500) throw new ProtocolError("invalid documents");
    let previous = "";
    let bytes = (value.queryTokenCount as number) * TOKEN_BYTES;
    for (const item of value.documents) {
      if (!isRecord(item)) throw new ProtocolError("invalid document metadata");
      exactKeys(item, ["chunkId", "tokenCount", "contentSha256"]);
      const chunkId = uuid(item.chunkId, "chunkId");
      if (chunkId <= previous) throw new ProtocolError("documents must be unique and sorted");
      previous = chunkId;
      bytes += integer(item.tokenCount, "tokenCount", 1, DOCUMENT_TOKENS) * TOKEN_BYTES;
      hash(item.contentSha256, "contentSha256");
    }
    if (bytes > MAX_BODY) throw new ProtocolError("token payload too large");
  }
  return value as unknown as StsMeta;
}

export function encodeRequest(metaInput: Omit<StsMeta, "identity">, payload: string | Uint8Array): Buffer {
  const meta = validateMeta({ ...metaInput, identity: identityOf(metaInput) }) as StsMeta;
  const header = Buffer.from(canonical(meta), "utf8");
  if (header.length > MAX_HEADER) throw new ProtocolError("header too large");
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const body = Buffer.concat([MAGIC, (() => { const b = Buffer.alloc(4); b.writeUInt32LE(header.length); return b; })(), header, data]);
  if (body.length > MAX_BODY) throw new ProtocolError("body too large");
  return body;
}

export function encodeTextsRequest(meta: Omit<StsMeta, "identity">, texts: string[]): Buffer {
  const parts = [Buffer.alloc(4)];
  parts[0]!.writeUInt32LE(texts.length);
  for (const text of texts) {
    const raw = Buffer.from(text, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32LE(raw.length);
    parts.push(length, raw);
  }
  return encodeRequest(meta, Buffer.concat(parts));
}

export function decodeRequest(body: Uint8Array): { meta: StsMeta; payload: Buffer | string | string[] } {
  const data = Buffer.from(body);
  if (data.length > MAX_BODY || data.length < 12 || !data.subarray(0, 8).equals(MAGIC)) throw new ProtocolError("invalid body or magic");
  const headerLength = data.readUInt32LE(8);
  if (headerLength < 2 || headerLength > MAX_HEADER || 12 + headerLength > data.length) throw new ProtocolError("invalid header length");
  let raw: unknown;
  try { raw = JSON.parse(data.subarray(12, 12 + headerLength).toString("utf8")); } catch { throw new ProtocolError("invalid metadata JSON"); }
  if (!data.subarray(12, 12 + headerLength).equals(Buffer.from(canonical(raw), "utf8"))) throw new ProtocolError("metadata JSON is not canonical");
  const meta = validateMeta(raw);
  const payload = data.subarray(12 + headerLength);
  if (meta.kind === "query") {
    if (payload.length < 1 || payload.length > 16 * 1024) throw new ProtocolError("invalid query payload");
    const text = payload.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(payload)) throw new ProtocolError("invalid query UTF8");
    return { meta, payload: text };
  }
  if (meta.kind === "encode") {
    if (payload.length < 4 || payload.length > 8 * 1024 * 1024) throw new ProtocolError("invalid encode payload");
    const count = payload.readUInt32LE(0);
    if (count < 1 || count > (meta.maxDocuments ?? 0)) throw new ProtocolError("invalid text count");
    let offset = 4;
    const texts: string[] = [];
    for (let i = 0; i < count; i++) {
      if (offset + 4 > payload.length) throw new ProtocolError("truncated text length");
      const size = payload.readUInt32LE(offset);
      offset += 4;
      if (size < 1 || size > 256 * 1024 || offset + size > payload.length) throw new ProtocolError("invalid text length");
      const rawText = payload.subarray(offset, offset + size);
      const text = rawText.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(rawText)) throw new ProtocolError("invalid text UTF8");
      texts.push(text);
      offset += size;
    }
    if (offset !== payload.length) throw new ProtocolError("trailing encode bytes");
    return { meta, payload: texts };
  }
  const expected = (meta.queryTokenCount ?? 0) * TOKEN_BYTES + (meta.documents ?? []).reduce((sum, doc) => sum + doc.tokenCount * TOKEN_BYTES, 0);
  if (payload.length !== expected) throw new ProtocolError("token payload length mismatch");
  const queryBytes = payload.subarray(0, (meta.queryTokenCount ?? 0) * TOKEN_BYTES);
  if (sha256(queryBytes) !== meta.querySha256) throw new ProtocolError("query token hash mismatch");
  validateTokenBytes(queryBytes, meta.queryTokenCount ?? 0);
  let offset = queryBytes.length;
  for (const doc of meta.documents ?? []) {
    const end = offset + doc.tokenCount * TOKEN_BYTES;
    if (sha256(payload.subarray(offset, end)) !== doc.contentSha256) throw new ProtocolError("document token hash mismatch");
    validateTokenBytes(payload.subarray(offset, end), doc.tokenCount);
    offset = end;
  }
  return { meta, payload };
}

function validateResponseMeta(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || value.v !== 1) throw new ProtocolError("invalid response metadata");
  const kind = value.kind;
  if (kind === "error") {
    exactKeys(value, ["v", "kind", "requestId", "error"]);
    string(value.requestId, "requestId", 128);
    if (!isRecord(value.error)) throw new ProtocolError("invalid error metadata");
    exactKeys(value.error, ["code", "message"]);
    if (!["INVALID_REQUEST", "IDENTITY_MISMATCH", "TOKEN_ERROR", "INTERNAL_ERROR"].includes(String(value.error.code))) throw new ProtocolError("invalid error code");
    string(value.error.message, "error message", 512);
    return value;
  }
  if (kind === "query") exactKeys(value, ["v", "kind", "requestId", "identity", "tokenCount", "tokenSha256"]);
  else if (kind === "encode") exactKeys(value, ["v", "kind", "requestId", "identity", "documents"]);
  else if (kind === "score") exactKeys(value, ["v", "kind", "requestId", "identity", "scores"]);
  else throw new ProtocolError("invalid response kind");
  string(value.requestId, "requestId", 128);
  hash(value.identity, "identity");
  if (kind === "query") {
    integer(value.tokenCount, "tokenCount", 1, QUERY_TOKENS);
    hash(value.tokenSha256, "tokenSha256");
  } else if (kind === "encode") {
    if (!Array.isArray(value.documents) || value.documents.length < 1 || value.documents.length > 128) throw new ProtocolError("invalid encoded documents");
    value.documents.forEach((document, index) => {
      if (!isRecord(document)) throw new ProtocolError("invalid encoded document metadata");
      exactKeys(document, ["textIndex", "tokenCount", "tokenSha256"]);
      if (integer(document.textIndex, "textIndex", 0, 127) !== index) throw new ProtocolError("encoded document order mismatch");
      integer(document.tokenCount, "tokenCount", 1, DOCUMENT_TOKENS);
      hash(document.tokenSha256, "tokenSha256");
    });
  } else {
    if (!Array.isArray(value.scores) || value.scores.length < 1 || value.scores.length > 500) throw new ProtocolError("invalid scores");
    let previous = "";
    for (const score of value.scores) {
      if (!isRecord(score)) throw new ProtocolError("invalid score metadata");
      exactKeys(score, ["chunkId"]);
      const chunkId = uuid(score.chunkId, "chunkId");
      if (chunkId <= previous) throw new ProtocolError("scores must be unique and sorted");
      previous = chunkId;
    }
  }
  return value;
}

function responsePayloadSize(meta: Record<string, unknown>): number {
  if (meta.kind === "query") return (meta.tokenCount as number) * TOKEN_BYTES;
  if (meta.kind === "encode") return (meta.documents as Array<{ tokenCount: number }>).reduce((sum, document) => sum + document.tokenCount * TOKEN_BYTES, 0);
  if (meta.kind === "score") return (meta.scores as unknown[]).length * 4;
  return 0;
}

export function encodeResponse(meta: Record<string, unknown>, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  validateResponseMeta(meta);
  if (payload.length !== responsePayloadSize(meta)) throw new ProtocolError("response payload length mismatch");
  const header = Buffer.from(canonical(meta), "utf8");
  if (header.length > MAX_HEADER) throw new ProtocolError("response header too large");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const body = Buffer.concat([RESPONSE_MAGIC, length, header, Buffer.from(payload)]);
  if (body.length > MAX_BODY) throw new ProtocolError("response body too large");
  return body;
}

export function decodeResponse(body: Uint8Array): { meta: Record<string, unknown>; payload: Buffer } {
  const data = Buffer.from(body);
  if (data.length < 12 || data.length > MAX_BODY || !data.subarray(0, 8).equals(RESPONSE_MAGIC)) throw new ProtocolError("invalid response frame");
  const headerLength = data.readUInt32LE(8);
  if (headerLength < 2 || headerLength > MAX_HEADER || 12 + headerLength > data.length) throw new ProtocolError("invalid response header length");
  let meta: unknown;
  try { meta = JSON.parse(data.subarray(12, 12 + headerLength).toString("utf8")); } catch { throw new ProtocolError("invalid response JSON"); }
  if (!data.subarray(12, 12 + headerLength).equals(Buffer.from(canonical(meta), "utf8"))) throw new ProtocolError("response JSON is not canonical");
  const response = validateResponseMeta(meta);
  const payload = data.subarray(12 + headerLength);
  if (payload.length !== responsePayloadSize(response)) throw new ProtocolError("response payload length mismatch");
  if (response.kind === "query") {
    if (sha256(payload) !== response.tokenSha256) throw new ProtocolError("response token hash mismatch");
    validateTokenBytes(payload, response.tokenCount as number);
  } else if (response.kind === "encode") {
    let offset = 0;
    for (const document of response.documents as Array<{ tokenCount: number; tokenSha256: string }>) {
      const end = offset + document.tokenCount * TOKEN_BYTES;
      if (sha256(payload.subarray(offset, end)) !== document.tokenSha256) throw new ProtocolError("encoded token hash mismatch");
      validateTokenBytes(payload.subarray(offset, end), document.tokenCount);
      offset = end;
    }
  } else if (response.kind === "score") {
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    for (let index = 0; index < payload.length; index += 4) {
      if (!Number.isFinite(view.getFloat32(index, true))) throw new ProtocolError("non-finite score");
    }
  }
  return { meta: response, payload };
}

export function tokensToBytes(tokens: number[] | Float32Array): Buffer {
  const values = Array.from(tokens);
  if (values.length === 0 || values.length % DIM !== 0 || values.length > DOCUMENT_TOKENS * DIM || values.some((n) => !Number.isFinite(n))) throw new ProtocolError("invalid tokens");
  const output = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => {
    const converted = float32ToFloat16(value);
    if (!Number.isFinite(converted)) throw new ProtocolError("non-finite float16 token");
    output.writeUInt16LE(converted, index * 2);
  });
  return output;
}

export function bytesToTokens(data: Uint8Array, tokenCount: number): Float32Array {
  if (!Number.isInteger(tokenCount) || tokenCount < 1 || tokenCount > DOCUMENT_TOKENS || data.length !== tokenCount * TOKEN_BYTES) throw new ProtocolError("invalid stored tokens");
  const input = Buffer.from(data);
  const output = new Float32Array(tokenCount * DIM);
  for (let i = 0; i < output.length; i++) {
    output[i] = float16ToFloat32(input.readUInt16LE(i * 2));
    if (!Number.isFinite(output[i])) throw new ProtocolError("non-finite stored token");
  }
  return output;
}

export function maxsim(query: Float32Array, documents: Float32Array[]): Float32Array {
  if (query.length === 0 || query.length > QUERY_TOKENS * DIM || query.length % DIM !== 0 || query.some((n) => !Number.isFinite(n))) throw new ProtocolError("invalid query");
  if (documents.length < 1 || documents.length > 500) throw new ProtocolError("invalid documents");
  const queryTokens = query.length / DIM;
  const scores = new Float32Array(documents.length);
  documents.forEach((document, documentIndex) => {
    if (document.length === 0 || document.length > DOCUMENT_TOKENS * DIM || document.length % DIM !== 0 || document.some((n) => !Number.isFinite(n))) throw new ProtocolError("invalid document");
    let score = 0;
    for (let q = 0; q < queryTokens; q++) {
      let best = -Infinity;
      for (let d = 0; d < document.length / DIM; d++) {
        let dot = 0;
        for (let dim = 0; dim < DIM; dim++) dot += query[q * DIM + dim]! * document[d * DIM + dim]!;
        if (dot > best) best = dot;
      }
      score += best;
    }
    scores[documentIndex] = score;
  });
  return scores;
}
