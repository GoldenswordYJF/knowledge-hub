import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ALGORITHM, DIM, DOCUMENT_TOKENS, MAX_BODY, PRECISION, ProtocolError, type StsMeta,
  TOKEN_BYTES, bytesToTokens, decodeRequest, decodeResponse, encodeRequest, encodeResponse,
  encodeTextsRequest, identityOf, maxsim, sha256, tokensToBytes,
} from "../../apps/api/src/common/sts-protocol";

const providerId = "11111111-1111-4111-8111-111111111111";
const chunkA = "00000000-0000-4000-8000-000000000001";
const chunkB = "00000000-0000-4000-8000-000000000002";
const tokenizerHash = "a".repeat(64);
const common: Omit<StsMeta, "identity" | "kind"> = {
  v: 1, requestId: "probe-sts-query", providerId,
  model: "jinaai/jina-colbert-v2", revision: "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
  dim: DIM, precision: PRECISION, tokenizerHash, algorithm: ALGORITHM,
};
const identity = identityOf(common);
const queryMeta = { ...common, identity, kind: "query" as const, queryMaxTokens: 32 } satisfies StsMeta;
const encodeMeta = { ...common, requestId: "probe-sts-encode", identity, kind: "encode" as const, maxDocuments: 128, maxDocumentTokens: DOCUMENT_TOKENS } satisfies StsMeta;
const query = new Float32Array(DIM * 2);
query[0] = 1;
query[DIM + 1] = 2;
const documentA = new Float32Array(DIM);
documentA[0] = 3;
documentA[1] = 4;
const documentB = new Float32Array(DIM * 2);
documentB[0] = 1;
documentB[DIM + 1] = 1;
const queryBytes = tokensToBytes(query);
const documentABytes = tokensToBytes(documentA);
const documentBBytes = tokensToBytes(documentB);
const scoreMeta = {
  ...common, requestId: "probe-sts-score", identity, kind: "score" as const,
  queryTokenCount: 2, querySha256: sha256(queryBytes),
  documents: [
    { chunkId: chunkA, tokenCount: 1, contentSha256: sha256(documentABytes) },
    { chunkId: chunkB, tokenCount: 2, contentSha256: sha256(documentBBytes) },
  ],
} satisfies StsMeta;
const checks: string[] = [];
const ok = (name: string) => checks.push(name);
const rejects = (name: string, action: () => unknown) => {
  assert.throws(action, ProtocolError);
  ok(name);
};

const queryFrame = encodeRequest(queryMeta, "Zynq7000 的 PS 以太网 MAC 怎么接入两颗 DP83867");
assert.equal(decodeRequest(queryFrame).payload, "Zynq7000 的 PS 以太网 MAC 怎么接入两颗 DP83867");
ok("R-702 query_frame_roundtrip");
const encodeFrame = encodeTextsRequest(encodeMeta, ["甲", "DP83867 与 EMIO"]);
assert.deepEqual(decodeRequest(encodeFrame).payload, ["甲", "DP83867 与 EMIO"]);
ok("R-703 encode_frame_roundtrip");
const scoreFrame = encodeRequest(scoreMeta, Buffer.concat([queryBytes, documentABytes, documentBBytes]));
assert.deepEqual(decodeRequest(scoreFrame).payload, Buffer.concat([queryBytes, documentABytes, documentBBytes]));
ok("R-704 score_frame_roundtrip");
assert.deepEqual(Array.from(maxsim(query, [documentA, documentB])), [11, 3]);
ok("R-705 maxsim_hand_calculation");
assert.deepEqual(Array.from(bytesToTokens(documentABytes, 1)), Array.from(documentA));
ok("R-706 float16_little_endian_roundtrip");

const queryResponseMeta = { v: 1, kind: "query", requestId: common.requestId, identity, tokenCount: 2, tokenSha256: sha256(queryBytes) };
const queryResponse = encodeResponse(queryResponseMeta, queryBytes);
assert.equal(decodeResponse(queryResponse).payload.toString("hex"), queryBytes.toString("hex"));
ok("R-707 query_response_schema");
const encodeResponseMeta = {
  v: 1, kind: "encode", requestId: encodeMeta.requestId, identity,
  documents: [
    { textIndex: 0, tokenCount: 1, tokenSha256: sha256(documentABytes) },
    { textIndex: 1, tokenCount: 2, tokenSha256: sha256(documentBBytes) },
  ],
};
const encodeResponseFrame = encodeResponse(encodeResponseMeta, Buffer.concat([documentABytes, documentBBytes]));
assert.equal(decodeResponse(encodeResponseFrame).payload.length, documentABytes.length + documentBBytes.length);
ok("R-708 encode_response_schema");
const scoreValues = maxsim(query, [documentA, documentB]);
const scorePayload = Buffer.alloc(8);
scorePayload.writeFloatLE(scoreValues[0]!, 0);
scorePayload.writeFloatLE(scoreValues[1]!, 4);
const scoreResponseMeta = { v: 1, kind: "score", requestId: scoreMeta.requestId, identity, scores: [{ chunkId: chunkA }, { chunkId: chunkB }] };
const scoreResponse = encodeResponse(scoreResponseMeta, scorePayload);
assert.equal(decodeResponse(scoreResponse).payload.readFloatLE(0), 11);
ok("R-709 score_response_order_and_float32");
const errorResponse = encodeResponse({ v: 1, kind: "error", requestId: "bad", error: { code: "INVALID_REQUEST", message: "invalid frame" } });
assert.equal(decodeResponse(errorResponse).meta.kind, "error");
ok("R-710 error_response_schema");

rejects("R-711 reject_bad_magic", () => decodeRequest(Buffer.concat([Buffer.from("BADMAGIC"), queryFrame.subarray(8)])));
rejects("R-712 reject_bad_header_length", () => decodeRequest(Buffer.concat([queryFrame.subarray(0, 8), Buffer.from([255, 255, 255, 255]), queryFrame.subarray(12)])));
const noncanonical = Buffer.from(queryFrame);
noncanonical[12] = 32;
rejects("R-713 reject_noncanonical_header", () => decodeRequest(noncanonical));
rejects("R-714 reject_invalid_query_utf8", () => decodeRequest(encodeRequest(queryMeta, Buffer.from([0xff]))));
rejects("R-715 reject_encode_trailing_bytes", () => decodeRequest(Buffer.concat([encodeFrame, Buffer.from([0])])));
rejects("R-716 reject_wrong_dimension", () => decodeRequest(encodeRequest({ ...queryMeta, dim: 64 as never }, "q")));
const wrongIdentityFrame = Buffer.from(queryFrame);
wrongIdentityFrame.write("0".repeat(64), wrongIdentityFrame.indexOf(Buffer.from(identity)), 64, "ascii");
rejects("R-717 reject_wrong_identity", () => decodeRequest(wrongIdentityFrame));
rejects("R-718 reject_query_token_hash", () => decodeRequest(encodeRequest({ ...scoreMeta, querySha256: "0".repeat(64) }, Buffer.concat([queryBytes, documentABytes, documentBBytes]))));
rejects("R-719 reject_duplicate_documents", () => decodeRequest(encodeRequest({ ...scoreMeta, documents: [scoreMeta.documents[0]!, scoreMeta.documents[0]!] }, Buffer.concat([queryBytes, documentABytes, documentABytes]))));
rejects("R-720 reject_unsorted_documents", () => decodeRequest(encodeRequest({ ...scoreMeta, documents: [...scoreMeta.documents].reverse() }, Buffer.concat([queryBytes, documentABytes, documentBBytes]))));
rejects("R-721 reject_nonfinite_token", () => tokensToBytes(new Float32Array([NaN, ...new Float32Array(DIM - 1)])));
rejects("R-722 reject_float16_overflow", () => tokensToBytes(new Float32Array([1e20, ...new Float32Array(DIM - 1)])));
rejects("R-723 reject_response_hash", () => decodeResponse(encodeResponse({ ...queryResponseMeta, tokenSha256: "0".repeat(64) }, queryBytes)));
rejects("R-724 reject_score_order", () => decodeResponse(encodeResponse({ ...scoreResponseMeta, scores: [...scoreResponseMeta.scores].reverse() }, scorePayload)));
rejects("R-725 reject_response_extra_field", () => decodeResponse(encodeResponse({ ...errorResponse, extra: true } as never)));
const nonFiniteTokenBytes = Buffer.alloc(TOKEN_BYTES);
nonFiniteTokenBytes.writeUInt16LE(0x7c00, 0);
const nonFiniteQueryMeta = { ...scoreMeta, queryTokenCount: 1, querySha256: sha256(nonFiniteTokenBytes) };
const nonFiniteDocMeta = { ...scoreMeta, documents: [{ chunkId: chunkA, tokenCount: 1, contentSha256: sha256(nonFiniteTokenBytes) }] };
rejects("R-735 reject_nonfinite_score_query", () => decodeRequest(encodeRequest(nonFiniteQueryMeta, Buffer.concat([nonFiniteTokenBytes, documentABytes, documentBBytes]))));
rejects("R-736 reject_nonfinite_score_document", () => decodeRequest(encodeRequest(nonFiniteDocMeta, Buffer.concat([queryBytes, nonFiniteTokenBytes]))));
rejects("R-737 reject_nonfinite_query_response", () => decodeResponse(encodeResponse({ ...queryResponseMeta, tokenCount: 1, tokenSha256: sha256(nonFiniteTokenBytes) }, nonFiniteTokenBytes)));
rejects("R-738 reject_nonfinite_encode_response", () => decodeResponse(encodeResponse({ ...encodeResponseMeta, documents: [{ textIndex: 0, tokenCount: 1, tokenSha256: sha256(nonFiniteTokenBytes) }] }, nonFiniteTokenBytes)));

const maxStoredQuery = tokensToBytes(new Float32Array(32 * DIM));
const maxStoredDocument = tokensToBytes(new Float32Array(DOCUMENT_TOKENS * DIM));
const maxDocuments = Array.from({ length: 500 }, (_, index) => ({
  chunkId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  tokenCount: DOCUMENT_TOKENS,
  contentSha256: sha256(maxStoredDocument),
}));
const maxMeta = { ...scoreMeta, queryTokenCount: 32, querySha256: sha256(maxStoredQuery), documents: maxDocuments };
const maxPayload = Buffer.concat([maxStoredQuery, ...Array.from({ length: 500 }, () => maxStoredDocument)]);
const maxFrame = encodeRequest(maxMeta, maxPayload);
assert.ok(maxFrame.length <= MAX_BODY);
assert.equal(decodeRequest(maxFrame).payload.length, maxPayload.length);
ok("R-726 max_500x512_frame_within_64mib");
rejects("R-727 reject_body_over_64mib", () => encodeRequest(queryMeta, Buffer.alloc(MAX_BODY)));

const float16EdgeValues = new Float32Array(DIM);
[0, -0, 2 ** -24, 2 ** -25, 3 * 2 ** -24, 1, 1 + 2 ** -11, 1 + 3 * 2 ** -11, 65504, 65519, -65504, -1, -(2 ** -24)].forEach((value, index) => {
  float16EdgeValues[index] = value;
});
const float16EdgeBytes = tokensToBytes(float16EdgeValues);

const fixture = {
  query: queryFrame.toString("base64"),
  encode: encodeFrame.toString("base64"),
  score: scoreFrame.toString("base64"),
  queryResponse: queryResponse.toString("base64"),
  encodeResponse: encodeResponseFrame.toString("base64"),
  scoreResponse: scoreResponse.toString("base64"),
  errorResponse: errorResponse.toString("base64"),
  queryBytes: queryBytes.toString("base64"),
  documentABytes: documentABytes.toString("base64"),
  documentBBytes: documentBBytes.toString("base64"),
  float16EdgeBytes: float16EdgeBytes.toString("base64"),
  maxsim: Array.from(scoreValues),
};
let projectRoot = resolve(".");
while (!existsSync(join(projectRoot, "pnpm-workspace.yaml"))) {
  const parent = dirname(projectRoot);
  if (parent === projectRoot) throw new Error("project root not found");
  projectRoot = parent;
}
writeFileSync(join(projectRoot, "var/sts-protocol-golden.json"), JSON.stringify(fixture, null, 2) + "\n");
console.log(JSON.stringify({ passed: checks.length, total: checks.length, checks, maxFrameBytes: maxFrame.length }, null, 2));
