#!/usr/bin/env node
// S3/MinIO 驱动真跑探针。两种目标，同一套断言：
//   缺省           —— 本地起"会验签的假 S3 服务"，签名用 botocore 独立复算（无需外部服务）。
//   KH_S3_ENDPOINT —— 打真实 S3 服务（本机用 RustFS 1.0.6 验证；MinIO 同协议），先建桶再跑闭环。
// A.4 扩展：假 S3 增加 query 预签名验签、multipart 生命周期（create/part/complete/list/abort）、CopyObject。
// 运行（WSL 内）：
//   node /mnt/d/Projects/Homework/knowledge-hub/tools/probe-s3-driver.mjs
//   KH_S3_ENDPOINT=127.0.0.1:9000 KH_S3_ACCESS=khadmin KH_S3_SECRET=xxx \
//     node /mnt/d/Projects/Homework/knowledge-hub/tools/probe-s3-driver.mjs
// 前置：apps/api/dist 已编译；pip 里有 botocore（tools/sigv4_oracle.py 依赖）。
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { S3Storage, signedHeaders } from "../apps/api/dist/storage/s3.storage.js";
import { ObjectMissingError } from "../apps/api/dist/storage/storage.port.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORACLE = path.join(HERE, "sigv4_oracle.py");
const REAL_ENDPOINT = process.env.KH_S3_ENDPOINT ?? "";
const ACCESS = process.env.KH_S3_ACCESS ?? "khadmin";
const SECRET = process.env.KH_S3_SECRET ?? "test-secret-key";
const BUCKET = process.env.KH_S3_BUCKET ?? "kh-objects";
const EMPTY_SHA256 = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
const md5 = (b) => createHash("md5").update(b).digest("hex");

const store = new Map();
/** uploadId → {key, parts: Map<partNumber,{body,etag,size}>} */
const multiparts = new Map();
let verifyCalls = 0;

/** 让 botocore 用同一时间戳独立复算 header 签名，返回它算出的 Authorization。 */
function oracleFor(method, url, headers, body) {
  const h = {
    host: headers.host,
    "x-amz-content-sha256": headers["x-amz-content-sha256"],
    "x-amz-date": headers["x-amz-date"],
  };
  if (headers.range) h.range = headers.range;
  if (headers["x-amz-copy-source"]) h["x-amz-copy-source"] = headers["x-amz-copy-source"];
  if (headers["content-type"]) h["content-type"] = headers["content-type"];
  try {
    return execFileSync("python3", [ORACLE], {
      input: JSON.stringify({
        method, url, headers: h, body_b64: body.toString("base64"),
        access_key: ACCESS, secret_key: SECRET, region: "us-east-1",
      }),
    }).toString();
  } catch (err) {
    throw new Error(`sigv4_oracle 调用失败：${(err.stderr ?? err.message).toString().slice(0, 300)}`);
  }
}

/** presign 对拍：botocore S3SigV4QueryAuth 用同一时间戳/有效期生成完整预签名 URL。 */
function oraclePresign(method, baseUrl, host, stamp, expires) {
  try {
    return JSON.parse(execFileSync("python3", [ORACLE], {
      input: JSON.stringify({
        mode: "presign", method, url: baseUrl, headers: { host, "x-amz-date": stamp },
        expires, access_key: ACCESS, secret_key: SECRET, region: "us-east-1", body_b64: "",
      }),
    }).toString()).url;
  } catch (err) {
    throw new Error(`sigv4_oracle presign 调用失败：${(err.stderr ?? err.message).toString().slice(0, 300)}`);
  }
}

function sigMatches(authorization, expected) {
  const got = String(authorization).match(/Signature=([0-9a-f]{64})/)?.[1] ?? "";
  const want = String(expected).match(/Signature=([0-9a-f]{64})/)?.[1] ?? "";
  return { got, want, ok: !!want && got === want };
}

function xmlError(res, code, msg) {
  res.writeHead(code === "NoSuchKey" || code === "NoSuchUpload" ? 404 : 403, { "content-type": "application/xml" });
  res.end(`<Error><Code>${code}</Code><Message>${msg}</Message></Error>`);
}

/** 缺省模式下的假 S3：先验签（botocore 复算），再按 path-style 键存取字节 + multipart 生命周期。 */
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const u = new URL(req.url ?? "", `http://${req.headers.host}`);
  const key = decodeURIComponent(u.pathname).replace(/^\/[^/]+\//, "");
  const q = u.searchParams;
  const isPresign = q.has("X-Amz-Signature");
  let why = "";

  if (isPresign) {
    // 预签名：剥离 X-Amz-* 认证参数还原 base URL，交 botocore 复算签名比对，并校验有效期。
    const op = new URLSearchParams();
    for (const [k, v] of q) if (!k.startsWith("X-Amz-")) op.set(k, v);
    const baseUrl = `${u.protocol}//${u.host}${u.pathname}${op.toString() ? `?${op.toString()}` : ""}`;
    const stamp = q.get("X-Amz-Date") ?? "";
    const expires = Number(q.get("X-Amz-Expires") ?? "0");
    const t = Date.parse(stamp.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/, "$1-$2-$3T$4:$5:$6Z"));
    if (Number.isFinite(t) && Date.now() > t + expires * 1000) why = "预签名已过期";
    if (!why) {
      const want = new URL(oraclePresign(req.method, baseUrl, u.host, stamp, expires)).searchParams.get("X-Amz-Signature");
      verifyCalls += 1;
      const got = q.get("X-Amz-Signature");
      if (!want || got !== want) why = `预签名不符 got=${String(got).slice(0, 16)} want=${String(want).slice(0, 16)}`;
    }
  } else {
    const auth = String(req.headers.authorization ?? "");
    const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
    if (!auth.startsWith("AWS4-HMAC-SHA256 ")) why = "缺少 SigV4 头";
    else if (payloadHash !== createHash("sha256").update(body).digest("hex")) why = "x-amz-content-sha256 与载荷不符";
    if (!why) {
      const signedNames = (auth.match(/SignedHeaders=([^,]+)/)?.[1] ?? "").split(";");
      const headers = {};
      for (const n of signedNames) headers[n] = String(req.headers[n] ?? "");
      const oracle = JSON.parse(oracleFor(req.method, `${u.protocol}//${u.host}${u.pathname}${u.search}`, headers, body)).authorization;
      verifyCalls += 1;
      const m = sigMatches(auth, oracle);
      if (!m.ok) why = `签名不符 got=${m.got.slice(0, 16)} want=${m.want.slice(0, 16)}`;
    }
  }
  if (why) return xmlError(res, "SignatureDoesNotMatch", why);

  // 预签名 PUT：分片（uploadId+partNumber）或整对象。
  if (isPresign && req.method === "PUT") {
    if (q.has("uploadId") && q.has("partNumber")) {
      const mp = multiparts.get(q.get("uploadId"));
      if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
      const n = Number(q.get("partNumber"));
      const etag = md5(body);
      mp.parts.set(n, { body, etag, size: body.byteLength });
      res.writeHead(200, { etag: `"${etag}"` });
      return res.end();
    }
    store.set(key, body);
    res.writeHead(200, { etag: `"${md5(body)}"` });
    return res.end();
  }
  // 初始化分片上传 POST ?uploads=
  if (req.method === "POST" && q.has("uploads")) {
    const uploadId = `mp-${randomUUID()}`;
    multiparts.set(uploadId, { key, parts: new Map() });
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  // 完成分片 POST ?uploadId=（XML 清单）：按清单顺序拼装落键。
  if (req.method === "POST" && q.has("uploadId")) {
    const mp = multiparts.get(q.get("uploadId"));
    if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
    const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
    const assembled = Buffer.concat(nums.map((n) => mp.parts.get(n)?.body ?? Buffer.alloc(0)));
    store.set(mp.key, assembled);
    const etag = md5(assembled);
    multiparts.delete(q.get("uploadId"));
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<CompleteMultipartUploadResult><Location>http://${u.host}/${BUCKET}/${mp.key}</Location><Bucket>${BUCKET}</Bucket><Key>${mp.key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
  }
  // 列出分片 GET ?uploadId=
  if (req.method === "GET" && q.has("uploadId")) {
    const mp = multiparts.get(q.get("uploadId"));
    if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
    const partsXml = [...mp.parts.entries()].sort((a, b) => a[0] - b[0])
      .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${p.etag}"</ETag><Size>${p.size}</Size></Part>`).join("");
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<ListPartsResult><Bucket>${BUCKET}</Bucket><Key>${mp.key}</Key><UploadId>${q.get("uploadId")}</UploadId>${partsXml}</ListPartsResult>`);
  }
  // 中止分片 DELETE ?uploadId=
  if (req.method === "DELETE" && q.has("uploadId")) {
    multiparts.delete(q.get("uploadId"));
    res.writeHead(204);
    return res.end();
  }
  // CopyObject：PUT 带 x-amz-copy-source。
  if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
    const src = decodeURIComponent(String(req.headers["x-amz-copy-source"])).replace(/^\/[^/]+\//, "");
    const hit = store.get(src);
    if (!hit) return xmlError(res, "NoSuchKey", "源键不存在");
    store.set(key, Buffer.from(hit));
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<CopyObjectResult><LastModified>${new Date().toISOString()}</LastModified><ETag>"${md5(hit)}"</ETag></CopyObjectResult>`);
  }
  if (req.method === "PUT") {
    store.set(key, body);
    res.writeHead(200, { etag: `"${md5(body)}"` });
    return res.end();
  }
  if (req.method === "HEAD") {
    const hit = store.get(key);
    if (!hit) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-length": String(hit.byteLength) });
    return res.end();
  }
  if (req.method === "GET") {
    const hit = store.get(key);
    if (!hit) return xmlError(res, "NoSuchKey", "键不存在");
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
    if (m) {
      const s = Number(m[1]);
      const e = Math.min(Number(m[2]), hit.byteLength - 1);
      if (s >= hit.byteLength || s > e) {
        res.writeHead(416, { "content-range": `bytes */${hit.byteLength}` });
        return res.end();
      }
      const part = hit.subarray(s, e + 1);
      res.writeHead(206, {
        "content-length": String(part.byteLength),
        "content-range": `bytes ${s}-${e}/${hit.byteLength}`,
      });
      return res.end(part);
    }
    res.writeHead(200, { "content-length": String(hit.byteLength) });
    return res.end(hit);
  }
  if (req.method === "DELETE") {
    store.delete(key);
    res.writeHead(204);
    return res.end();
  }
  res.writeHead(501).end();
});

const cfg = {
  endpoint: REAL_ENDPOINT,
  accessKey: ACCESS,
  secretKey: SECRET,
  bucket: BUCKET,
  useSsl: false,
  region: "us-east-1",
};
if (!REAL_ENDPOINT) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  cfg.endpoint = `127.0.0.1:${server.address().port}`;
} else {
  // 真实服务：path-style 建桶（PUT /{bucket}/），已存在则忽略。
  const hdrs = signedHeaders(cfg, "PUT", `/${BUCKET}/`, EMPTY_SHA256, new Date());
  const r = await fetch(`http://${cfg.endpoint}/${BUCKET}/`, { method: "PUT", headers: hdrs });
  console.log(`[real] 建桶 ${BUCKET} → HTTP ${r.status} ${await r.text().catch(() => "")}`.slice(0, 160));
}
const storage = new S3Storage(cfg);

let pass = 0;
let fail = 0;
async function check(desc, fn) {
  try {
    await fn();
    console.log(`PASS  ${desc}`);
    pass += 1;
  } catch (err) {
    console.log(`FAIL  ${desc}\n      ${err && err.message}`);
    fail += 1;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** 服务端是否真的存住了这串字节：缺省模式查内存 Map，真实模式只能靠读回。 */
async function expectStored(k, bytes) {
  if (REAL_ENDPOINT) {
    const got = await storage.get(k);
    assert(got.equals(bytes), `真实服务取回字节不一致：${got.toString("hex").slice(0, 40)}`);
  } else {
    assert(store.get(k)?.equals(bytes), "服务端收到的字节与提交不一致");
    assert(store.get(k).byteLength === bytes.byteLength, "长度被截断");
  }
}

const key = `2b/${createHash("sha256").update("kh-probe").digest("hex")}`;
const bytes = Buffer.from([0x00, 0xff, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x70, 0x61, 0x79, 0x6c, 0x6f, 0x61, 0x64, 0x7d]);

await check("put 落键且字节完整（含 0x00/0xff 二进制）", async () => {
  await storage.put(key, bytes);
  await expectStored(key, bytes);
});

await check("get 原样取回二进制", async () => {
  const got = await storage.get(key);
  assert(got.equals(bytes), `取回内容不一致：${got.toString("hex")}`);
});

await check("缺字节时 get 抛 ObjectMissingError", async () => {
  let caught;
  try {
    await storage.get("00/deadbeef");
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof ObjectMissingError, `应为 ObjectMissingError，实际 ${caught && caught.name}`);
});

await check("remove 后 get 报缺失", async () => {
  await storage.remove(key);
  let thrown = false;
  try {
    await storage.get(key);
  } catch {
    thrown = true;
  }
  assert(thrown, "删除后仍能读到字节");
});

await check("remove 不存在的键视为成功", async () => {
  await storage.remove("00/deadbeef");
});

await check("签名与 botocore 独立实现逐字节一致", async () => {
  if (REAL_ENDPOINT) {
    const stamp = new Date("2026-11-22T09:15:30Z");
    const mine = signedHeaders(cfg, "PUT", `/${BUCKET}/${key}`, createHash("sha256").update(bytes).digest("hex"), stamp);
    const theirs = JSON.parse(
      oracleFor("PUT", `http://${cfg.endpoint}/${BUCKET}/${key}`, { ...mine, body: undefined }, bytes),
    ).authorization;
    const m = sigMatches(mine.authorization, theirs);
    assert(m.ok, `签名不符 got=${m.got.slice(0, 16)} want=${m.want.slice(0, 16)}`);
    verifyCalls += 1;
  } else {
    assert(verifyCalls >= 5, `验签调用次数过少（${verifyCalls}），说明请求未真正经过 S3 协议`);
  }
});

const streamKey = `2c/${createHash("sha256").update("kh-probe-stream").digest("hex")}`;

async function streamBytes(k, range) {
  const stream = await storage.getStream(k, range);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

await check("stat 返回真实字节数，缺键抛 ObjectMissingError", async () => {
  await storage.put(streamKey, bytes);
  const { size } = await storage.stat(streamKey);
  assert(size === bytes.byteLength, `stat size=${size}，应为 ${bytes.byteLength}`);
  let caught;
  try {
    await storage.stat("00/deadbeef");
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof ObjectMissingError, `应为 ObjectMissingError，实际 ${caught && caught.name}`);
});

await check("getStream 全量流式取回与 put 字节一致", async () => {
  const got = await streamBytes(streamKey);
  assert(got.equals(bytes), `流式取回不一致：${got.toString("hex")}`);
});

await check("getStream Range 切片字节一致（含端点）", async () => {
  const got = await streamBytes(streamKey, { start: 2, end: 5 });
  assert(got.equals(bytes.subarray(2, 6)), `切片不一致：${got.toString("hex")}`);
});

await check("Range 头进入 SigV4 签名且与 botocore 逐字节一致", async () => {
  const stamp = new Date("2026-11-22T09:15:30Z");
  const mine = signedHeaders(cfg, "GET", `/${BUCKET}/${streamKey}`, EMPTY_SHA256, stamp, { range: "bytes=2-5" });
  assert(/SignedHeaders=[^,]*\brange\b/.test(mine.authorization), `range 未进 SignedHeaders：${mine.authorization}`);
  const theirs = JSON.parse(
    oracleFor("GET", `http://${cfg.endpoint}/${BUCKET}/${streamKey}`, mine, Buffer.alloc(0)),
  ).authorization;
  const m = sigMatches(mine.authorization, theirs);
  assert(m.ok, `签名不符 got=${m.got.slice(0, 16)} want=${m.want.slice(0, 16)}`);
  verifyCalls += 1;
});

await check("越界键在发起请求前即被拒绝", async () => {
  const before = verifyCalls;
  for (const bad of ["../etc/passwd", "/abs/key", "a\\b\\c"]) {
    let msg = "";
    try {
      await storage.get(bad);
    } catch (err) {
      msg = String(err && err.message);
    }
    assert(/非法对象键/.test(msg), `${bad} 未被拒绝：${msg || "无异常"}`);
  }
  assert(verifyCalls === before, "越界键竟发出了网络请求");
});

await check("密钥错误时被服务端 403 拒绝", async () => {
  const wrong = new S3Storage({ ...cfg, secretKey: "not-the-secret" });
  let msg = "";
  try {
    await wrong.put("01/two", Buffer.from("x"));
  } catch (err) {
    msg = String(err && err.message);
  }
  assert(/status=403/.test(msg), `错误密钥竟被接受：${msg || "无异常"}`);
  if (!REAL_ENDPOINT) assert(!store.has("01/two"), "错误密钥的请求竟落了对象");
});

await check("endpoint 与密钥的配置校验", () => {
  let m1 = "";
  try {
    new S3Storage({ ...cfg, endpoint: "http://127.0.0.1:9000" });
  } catch (err) {
    m1 = String(err && err.message);
  }
  assert(/MINIO_ENDPOINT 需为 host:port/.test(m1), `带 scheme 的 endpoint 未被拒：${m1}`);
  let m2 = "";
  try {
    new S3Storage({ ...cfg, secretKey: "" });
  } catch (err) {
    m2 = String(err && err.message);
  }
  assert(/MINIO_SECRET_KEY/.test(m2), `空密钥未被拒：${m2}`);
});

// ============ A.4 扩展：预签名 / multipart / CopyObject ============

await check("resumable 能力标记：S3=true", () => {
  assert(storage.resumable === true, "S3Storage.resumable 应为 true");
});

await check("presignPut 单对象：curl PUT 预签名 URL 落键且验签通过", async () => {
  const pk = `pa/${createHash("sha256").update("kh-presign-single").digest("hex")}`;
  const url = storage.presignPut(pk, 900);
  assert(/^https?:\/\/[^/]+\/.+X-Amz-Signature=[0-9a-f]{64}/.test(url), `预签名 URL 形制不对：${url.slice(0, 120)}`);
  const before = verifyCalls;
  const r = await fetch(url, { method: "PUT", body: bytes });
  assert(r.status === 200, `预签名 PUT → ${r.status} ${await r.text().catch(() => "")}`);
  assert(verifyCalls > before, "预签名请求未经 botocore 验签");
  await expectStored(pk, bytes);
  await storage.remove(pk);
});

await check("presignPut 签名与 botocore S3SigV4QueryAuth 逐字节一致（固定时间戳）", async () => {
  const stamp = new Date("2026-11-22T09:15:30Z");
  const fixed = new S3Storage(cfg, () => stamp);
  const pk = `pb/${createHash("sha256").update("kh-presign-oracle").digest("hex")}`;
  const url = fixed.presignPut(pk, 900);
  const u = new URL(url);
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const theirs = oraclePresign("PUT", baseUrl, u.host, "20261122T091530Z", 900);
  const got = u.searchParams.get("X-Amz-Signature");
  const want = new URL(theirs).searchParams.get("X-Amz-Signature");
  assert(got === want, `预签名不符 got=${String(got).slice(0, 16)} want=${String(want).slice(0, 16)}`);
  verifyCalls += 1;
});

await check("presignPut 分片子资源（partNumber+uploadId）签名与 botocore 一致", async () => {
  const stamp = new Date("2026-11-22T09:15:30Z");
  const fixed = new S3Storage(cfg, () => stamp);
  const pk = `pc/${createHash("sha256").update("kh-presign-part").digest("hex")}`;
  const url = fixed.presignPut(pk, 900, { uploadId: "mp-oracle", partNumber: 2 });
  const u = new URL(url);
  const op = new URLSearchParams();
  for (const [k, v] of u.searchParams) if (!k.startsWith("X-Amz-")) op.set(k, v);
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}?${op.toString()}`;
  const theirs = oraclePresign("PUT", baseUrl, u.host, "20261122T091530Z", 900);
  const got = u.searchParams.get("X-Amz-Signature");
  const want = new URL(theirs).searchParams.get("X-Amz-Signature");
  assert(got === want, `分片预签名不符 got=${String(got).slice(0, 16)} want=${String(want).slice(0, 16)}`);
  verifyCalls += 1;
});

await check("预签名过期被服务端拒绝（注入过去时间戳）", async () => {
  const past = new S3Storage(cfg, () => new Date(Date.now() - 3600_000));
  const pk = `pd/${createHash("sha256").update("kh-presign-expired").digest("hex")}`;
  const url = past.presignPut(pk, 900);
  const r = await fetch(url, { method: "PUT", body: bytes });
  assert(r.status === 403, `过期预签名应 403，实际 ${r.status}`);
  if (!REAL_ENDPOINT) assert(!store.has(pk), "过期预签名竟落了对象");
});

await check("预签名错误密钥被服务端 403 拒绝", async () => {
  const wrong = new S3Storage({ ...cfg, secretKey: "not-the-secret" });
  const pk = `pe/${createHash("sha256").update("kh-presign-wrong").digest("hex")}`;
  const url = wrong.presignPut(pk, 900);
  const r = await fetch(url, { method: "PUT", body: bytes });
  assert(r.status === 403, `错误密钥预签名应 403，实际 ${r.status}`);
});

await check("multipart 三分片闭环：create→presign PUT→listParts→complete→get 字节一致", async () => {
  const mk = `mf/${createHash("sha256").update("kh-multipart-full").digest("hex")}`;
  const p1 = Buffer.from("第一段-alpha-");
  const p2 = Buffer.from("第二段-beta-");
  const p3 = Buffer.from("第三段-gamma");
  const { uploadId } = await storage.createMultipart(mk);
  assert(uploadId, "createMultipart 未返回 uploadId");
  for (const [n, b] of [[1, p1], [2, p2], [3, p3]]) {
    const url = storage.presignPut(mk, 900, { uploadId, partNumber: n });
    const r = await fetch(url, { method: "PUT", body: b });
    assert(r.status === 200, `分片 ${n} PUT → ${r.status}`);
  }
  const listed = await storage.listParts(mk, uploadId);
  assert(listed.length === 3, `listParts 应 3 片，实际 ${listed.length}`);
  assert(listed.map((p) => p.partNumber).join(",") === "1,2,3", `分片号不对：${listed.map((p) => p.partNumber)}`);
  await storage.completeMultipart(mk, uploadId, listed.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
  const got = await storage.get(mk);
  assert(got.equals(Buffer.concat([p1, p2, p3])), `合并字节不一致：${got.toString()}`);
  await storage.remove(mk);
});

await check("multipart 子资源 header 签名与 botocore 一致（createMultipart ?uploads=）", async () => {
  const stamp = new Date("2026-11-22T09:15:30Z");
  const mk = `mg/${createHash("sha256").update("kh-mp-oracle").digest("hex")}`;
  const canonicalUri = `/${BUCKET}/${mk}`;
  const mine = signedHeaders(cfg, "POST", canonicalUri, EMPTY_SHA256, stamp, {}, "uploads=");
  const theirs = JSON.parse(
    oracleFor("POST", `http://${cfg.endpoint}${canonicalUri}?uploads=`, mine, Buffer.alloc(0)),
  ).authorization;
  const m = sigMatches(mine.authorization, theirs);
  assert(m.ok, `uploads 子资源签名不符 got=${m.got.slice(0, 16)} want=${m.want.slice(0, 16)}`);
  verifyCalls += 1;
});

await check("abortMultipart 回收分片：listParts 报 NoSuchUpload，对象未落键", async () => {
  const mk = `mh/${createHash("sha256").update("kh-multipart-abort").digest("hex")}`;
  const { uploadId } = await storage.createMultipart(mk);
  const url = storage.presignPut(mk, 900, { uploadId, partNumber: 1 });
  await fetch(url, { method: "PUT", body: Buffer.from("discarded") });
  await storage.abortMultipart(mk, uploadId);
  let thrown = false;
  try {
    await storage.listParts(mk, uploadId);
  } catch (err) {
    thrown = /NoSuchUpload|status=404/.test(String(err && err.message));
  }
  assert(thrown, "中止后 listParts 仍可读");
  if (!REAL_ENDPOINT) assert(!store.has(mk), "中止后竟落了对象");
});

await check("CopyObject 复制字节一致且 x-amz-copy-source 进签名与 botocore 一致", async () => {
  const src = `mi/${createHash("sha256").update("kh-copy-src").digest("hex")}`;
  const dst = `mj/${createHash("sha256").update("kh-copy-dst").digest("hex")}`;
  await storage.put(src, bytes);
  await storage.copy(src, dst);
  const got = await storage.get(dst);
  assert(got.equals(bytes), `复制字节不一致：${got.toString("hex")}`);
  const stamp = new Date("2026-11-22T09:15:30Z");
  const copySource = `/${BUCKET}/${src}`;
  const mine = signedHeaders(cfg, "PUT", `/${BUCKET}/${dst}`, EMPTY_SHA256, stamp, { "x-amz-copy-source": copySource });
  assert(/SignedHeaders=[^,]*x-amz-copy-source/.test(mine.authorization), `copy-source 未进 SignedHeaders：${mine.authorization}`);
  const theirs = JSON.parse(
    oracleFor("PUT", `http://${cfg.endpoint}/${BUCKET}/${dst}`, mine, Buffer.alloc(0)),
  ).authorization;
  const m = sigMatches(mine.authorization, theirs);
  assert(m.ok, `copy 签名不符 got=${m.got.slice(0, 16)} want=${m.want.slice(0, 16)}`);
  verifyCalls += 1;
  await storage.remove(src);
  await storage.remove(dst);
});

await check("公网双地址：presignPut 基址用 publicEndpoint 而非内网 endpoint", () => {
  const dual = new S3Storage({ ...cfg, endpoint: "10.0.0.1:9000", publicEndpoint: "public.example.com:443", publicUseSsl: true });
  const url = dual.presignPut("mk/x", 900);
  assert(url.startsWith("https://public.example.com:443/"), `预签名基址未用公网端点：${url.slice(0, 80)}`);
});

await storage.remove(streamKey);
if (!REAL_ENDPOINT) server.close();
console.log(`\nPASS=${pass} FAIL=${fail}（目标 ${REAL_ENDPOINT || "假 S3（botocore 验签）"}，桶 ${BUCKET}）`);
process.exit(fail ? 1 : 0);