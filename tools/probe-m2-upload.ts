/**
 * M2-A A.4 预签名分片直传/续传探针（契约 04 §5.5）。
 * 运行（WSL）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-upload.ts
 * 前置：apps/api/dist 已编译；pip 有 botocore（sigv4_oracle.py）；docker 可用（独立 Redis）。
 *
 * 架构：本进程内起"会验签的假 S3"（botocore 独立复算，无需 MinIO 镜像）+ 独立 Redis(6391)。
 *  - 状态机/并发/fencing/清扫/幂等：在进程内 Nest 上下文直调 UploadSessionService（minio 驱动→假 S3），
 *    可精确编排竞态（storage 钩子模拟清扫先回置），断言确定。
 *  - HTTP 契约：另起独立 API(4013，minio 驱动) 子进程，验控制器/DTO/跨用户/client-config。
 *  - fs 降级支路：打现网 :4000（fs 驱动）client/config resumableUpload=false。
 * 夹具：1 空间 + 管理员 + 圈外用户；结束全清理（含假 S3 字节、独立 Redis/API、DB 行）。
 */
import "reflect-metadata";
import { createServer } from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const ORACLE = path.join(ROOT, "tools/sigv4_oracle.py");
const ACCESS = "khadmin";
const SECRET = "test-secret-key";
const BUCKET = "kh-objects";
const DB = process.env.DATABASE_URL ?? "postgresql://kh:change_me_pg@localhost:5432/kh";
const HOST_IP = process.env.KH_HOST_IP ?? "172.29.64.1";
const REDIS_PORT = 6391;
const API_PORT = 4013;
const PART_SIZE = 65536; // 探针用小分片，multipart 在小文件即可触发
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
const sha256Hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}

// ============ 假 S3（验签 + path-style 存取 + multipart 生命周期 + CopyObject） ============
const store = new Map<string, Buffer>();
const multiparts = new Map<string, { key: string; parts: Map<number, { body: Buffer; etag: string; size: number }> }>();
let verifyCalls = 0;

function oracleFor(method: string, url: string, headers: Record<string, string>, body: Buffer) {
  const h: Record<string, string> = {
    host: headers.host, "x-amz-content-sha256": headers["x-amz-content-sha256"], "x-amz-date": headers["x-amz-date"],
  };
  if (headers.range) h.range = headers.range;
  if (headers["x-amz-copy-source"]) h["x-amz-copy-source"] = headers["x-amz-copy-source"];
  if (headers["content-type"]) h["content-type"] = headers["content-type"];
  return execFileSync("python3", [ORACLE], {
    input: JSON.stringify({ method, url, headers: h, body_b64: body.toString("base64"), access_key: ACCESS, secret_key: SECRET, region: "us-east-1" }),
  }).toString();
}
function oraclePresign(method: string, baseUrl: string, host: string, stamp: string, expires: number) {
  return JSON.parse(execFileSync("python3", [ORACLE], {
    input: JSON.stringify({ mode: "presign", method, url: baseUrl, headers: { host, "x-amz-date": stamp }, expires, access_key: ACCESS, secret_key: SECRET, region: "us-east-1", body_b64: "" }),
  }).toString()).url as string;
}
function sigMatches(a: string, b: string) {
  const g = String(a).match(/Signature=([0-9a-f]{64})/)?.[1] ?? "";
  const w = String(b).match(/Signature=([0-9a-f]{64})/)?.[1] ?? "";
  return !!w && g === w;
}
function xmlError(res: any, code: string, msg: string) {
  res.writeHead(code === "NoSuchKey" || code === "NoSuchUpload" ? 404 : 403, { "content-type": "application/xml" });
  res.end(`<Error><Code>${code}</Code><Message>${msg}</Message></Error>`);
}
const fakeS3 = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const u = new URL(req.url ?? "", `http://${req.headers.host}`);
  const key = decodeURIComponent(u.pathname).replace(/^\/[^/]+\//, "");
  const q = u.searchParams;
  const isPresign = q.has("X-Amz-Signature");
  let why = "";
  if (isPresign) {
    const op = new URLSearchParams();
    for (const [k, v] of q) if (!k.startsWith("X-Amz-")) op.set(k, v);
    const baseUrl = `${u.protocol}//${u.host}${u.pathname}${op.toString() ? `?${op.toString()}` : ""}`;
    const stamp = q.get("X-Amz-Date") ?? "";
    const expires = Number(q.get("X-Amz-Expires") ?? "0");
    const t = Date.parse(stamp.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/, "$1-$2-$3T$4:$5:$6Z"));
    if (Number.isFinite(t) && Date.now() > t + expires * 1000) why = "预签名已过期";
    if (!why) {
      const want = new URL(oraclePresign(req.method!, baseUrl, u.host, stamp, expires)).searchParams.get("X-Amz-Signature");
      verifyCalls++;
      if (!want || q.get("X-Amz-Signature") !== want) why = "预签名不符";
    }
  } else {
    const auth = String(req.headers.authorization ?? "");
    const payloadHash = String(req.headers["x-amz-content-sha256"] ?? "");
    if (!auth.startsWith("AWS4-HMAC-SHA256 ")) why = "缺少 SigV4 头";
    else if (payloadHash !== sha256Hex(body)) why = "载荷哈希不符";
    if (!why) {
      const names = (auth.match(/SignedHeaders=([^,]+)/)?.[1] ?? "").split(";");
      const headers: Record<string, string> = {};
      for (const n of names) headers[n] = String(req.headers[n] ?? "");
      const oracle = JSON.parse(oracleFor(req.method!, `${u.protocol}//${u.host}${u.pathname}${u.search}`, headers, body)).authorization;
      verifyCalls++;
      if (!sigMatches(auth, oracle)) why = "签名不符";
    }
  }
  if (why) return xmlError(res, "SignatureDoesNotMatch", why);
  if (isPresign && req.method === "PUT") {
    if (q.has("uploadId") && q.has("partNumber")) {
      const mp = multiparts.get(q.get("uploadId")!);
      if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
      const n = Number(q.get("partNumber"));
      const etag = md5(body);
      mp.parts.set(n, { body, etag, size: body.byteLength });
      res.writeHead(200, { etag: `"${etag}"` }); return res.end();
    }
    store.set(key, body); res.writeHead(200, { etag: `"${md5(body)}"` }); return res.end();
  }
  if (req.method === "POST" && q.has("uploads")) {
    const uploadId = `mp-${randomUUID()}`;
    multiparts.set(uploadId, { key, parts: new Map() });
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (req.method === "POST" && q.has("uploadId")) {
    const mp = multiparts.get(q.get("uploadId")!);
    if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
    const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
    const assembled = Buffer.concat(nums.map((n) => mp.parts.get(n)?.body ?? Buffer.alloc(0)));
    store.set(mp.key, assembled);
    multiparts.delete(q.get("uploadId")!);
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<CompleteMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${mp.key}</Key><ETag>"${md5(assembled)}"</ETag></CompleteMultipartUploadResult>`);
  }
  if (req.method === "GET" && q.has("uploadId")) {
    const mp = multiparts.get(q.get("uploadId")!);
    if (!mp) return xmlError(res, "NoSuchUpload", "uploadId 不存在");
    const partsXml = [...mp.parts.entries()].sort((a, b) => a[0] - b[0])
      .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${p.etag}"</ETag><Size>${p.size}</Size></Part>`).join("");
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<ListPartsResult><Bucket>${BUCKET}</Bucket><Key>${mp.key}</Key><UploadId>${q.get("uploadId")}</UploadId>${partsXml}</ListPartsResult>`);
  }
  if (req.method === "DELETE" && q.has("uploadId")) { multiparts.delete(q.get("uploadId")!); res.writeHead(204); return res.end(); }
  if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
    const src = decodeURIComponent(String(req.headers["x-amz-copy-source"])).replace(/^\/[^/]+\//, "");
    const hit = store.get(src);
    if (!hit) return xmlError(res, "NoSuchKey", "源键不存在");
    store.set(key, Buffer.from(hit));
    res.writeHead(200, { "content-type": "application/xml" });
    return res.end(`<CopyObjectResult><ETag>"${md5(hit)}"</ETag></CopyObjectResult>`);
  }
  if (req.method === "PUT") { store.set(key, body); res.writeHead(200, { etag: `"${md5(body)}"` }); return res.end(); }
  if (req.method === "HEAD") {
    const hit = store.get(key);
    if (!hit) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-length": String(hit.byteLength) }); return res.end();
  }
  if (req.method === "GET") {
    const hit = store.get(key);
    if (!hit) return xmlError(res, "NoSuchKey", "键不存在");
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ""));
    if (m) {
      const s = Number(m[1]), e = Math.min(Number(m[2]), hit.byteLength - 1);
      if (s >= hit.byteLength || s > e) { res.writeHead(416, { "content-range": `bytes */${hit.byteLength}` }); return res.end(); }
      const part = hit.subarray(s, e + 1);
      res.writeHead(206, { "content-length": String(part.byteLength), "content-range": `bytes ${s}-${e}/${hit.byteLength}` });
      return res.end(part);
    }
    res.writeHead(200, { "content-length": String(hit.byteLength) }); return res.end(hit);
  }
  if (req.method === "DELETE") { store.delete(key); res.writeHead(204); return res.end(); }
  res.writeHead(501).end();
});

const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 捕获服务抛出的 HttpException：返回 status/code/details（与控制器经 filter 后口径一致）。 */
async function call<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number; code?: string; reason?: string; resp: any }> {
  try { return { ok: true, value: await fn() }; }
  catch (e: any) {
    const status = typeof e?.getStatus === "function" ? e.getStatus() : 0;
    const resp = typeof e?.getResponse === "function" ? e.getResponse() : {};
    return { ok: false, status, code: resp?.code, reason: resp?.details?.reason, resp };
  }
}

(async () => {
  setTimeout(() => { console.error("[WATCHDOG] 240s 仍未结束，强制退出"); process.exit(3); }, 240_000).unref();

  // 1) 假 S3 监听 → 端口已知后再设 env（env.ts 在模块加载时读 process.env）。
  await new Promise<void>((r) => fakeS3.listen(0, "127.0.0.1", () => r()));
  const s3Port = (fakeS3.address() as any).port;
  const S3_ENDPOINT = `127.0.0.1:${s3Port}`;

  // 2) 独立 Redis（不触碰共享 kh-redis）。
  const redisContainer = "kh-probe-upload-redis";
  docker("rm", "-f", redisContainer);
  const runR = docker("run", "-d", "--name", redisContainer, "-p", `127.0.0.1:${REDIS_PORT}:6379`, "redis:7.2-alpine");
  if (runR.status !== 0) throw new Error(`独立 Redis 启动失败: ${runR.stderr}`);
  let rUp = false;
  for (let i = 0; i < 20; i++) { if (docker("exec", redisContainer, "redis-cli", "ping").stdout?.trim() === "PONG") { rUp = true; break; } await sleep(500); }
  if (!rUp) throw new Error("独立 Redis 未就绪");
  const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;

  // 3) 进程内 env（minio 驱动→假 S3）。
  Object.assign(process.env, {
    NODE_ENV: "development", DATABASE_URL: DB, KH_HOST_IP: HOST_IP, REDIS_URL,
    STORAGE_DRIVER: "minio", MINIO_ENDPOINT: S3_ENDPOINT, MINIO_ACCESS_KEY: ACCESS, MINIO_SECRET_KEY: SECRET,
    MINIO_BUCKET: BUCKET, MINIO_USE_SSL: "false", MINIO_REGION: "us-east-1",
    KH_UPLOAD_PART_SIZE: String(PART_SIZE), KH_UPLOAD_SESSION_HOURS: "24", KH_UPLOAD_PRESIGN_EXPIRES_SEC: "900",
    KH_UPLOAD_COMPLETING_LEASE_MS: "3600000",
  });

  // 4) 从 tsc 编译产物 dist 导入（esbuild/tsx 不 emit 装饰器元数据，Nest DI 须用 dist）。
  const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
  const { NestFactory } = apiRequire("@nestjs/core");
  const { Module } = apiRequire("@nestjs/common");
  const D = "../apps/api/dist";
  const { PrismaModule } = await import(`${D}/prisma/prisma.module.js`);
  const { PrismaService } = await import(`${D}/prisma/prisma.service.js`);
  const { UploadsModule } = await import(`${D}/uploads/uploads.module.js`);
  const { UploadSessionService } = await import(`${D}/uploads/upload-session.service.js`);
  const { STORAGE } = await import(`${D}/storage/storage.port.js`);
  const { objectKey } = await import(`${D}/uploads/upload.util.js`);
  const { hashToken, newToken } = await import(`${D}/common/session.js`);
  const argon2: any = apiRequire("argon2");
  const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };

  class ProbeModule {}
  Module({ imports: [PrismaModule, UploadsModule] })(ProbeModule);
  const app = await NestFactory.createApplicationContext(ProbeModule, { logger: ["error"] });
  const prisma = app.get(PrismaService);
  const svc = app.get(UploadSessionService);
  const storage = app.get<any>(STORAGE);
  // Redis 关停测试期间 ioredis 重连噪声静默（预期行为，非故障）。
  const { IngestProducer } = await import(`${D}/queue/ingest.producer.js`);
  const producer = app.get(IngestProducer);
  (producer as any).connection?.on?.("error", () => {});

  // 5) 夹具。
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@kh.local" } });
  const adminUser = { id: admin.id, email: admin.email, name: admin.name, isSystemAdmin: true, kind: "admin" };
  const spaceId = uuidv7();
  await prisma.space.create({ data: { id: spaceId, name: "M2 Upload 夹具", slug: `m2-upload-${spaceId}`, ownerId: admin.id } });
  const outId = uuidv7();
  const outEmail = `probe-upload-${outId}@kh.local`;
  await prisma.user.create({ data: { id: outId, email: outEmail, name: "Upload Outsider", passwordHash: await argon2.hash("ProbeUpload!2026"), status: "active", kind: "member" } });
  const outUser = { id: outId, email: outEmail, name: "Upload Outsider", isSystemAdmin: false, kind: "member" };

  const createdPages = new Set<string>();
  const createdObjects = new Set<string>();
  const sessionIds = new Set<string>();
  let child: ReturnType<typeof spawn> | null = null;
  const childLog = path.join(ROOT, "apps/api/probe_upload_4013.log");
  const trackSession = (r: any) => { if (r?.uploadId) sessionIds.add(r.uploadId); return r; };

  // 文本小文件（single）；二进制（multipart，octet-stream 无 magic 矛盾）。
  const textBuf = Buffer.from(`紫贝 A.4 直传正文 ${randomUUID()}\n第二行：内容寻址收口。\n`, "utf8");
  const textSha = sha256Hex(textBuf);
  const binBuf = Buffer.concat([randomBytes(16), Buffer.alloc(PART_SIZE * 3 - 16)]);
  for (let i = 16; i < binBuf.length; i++) binBuf[i] = (i * 31 + 7) & 0xff;
  const binSha = sha256Hex(binBuf);

  async function putPresigned(url: string, body: Buffer) {
    const r = await fetch(url, { method: "PUT", body });
    return { status: r.status, etag: r.headers.get("etag")?.replace(/^"|"$/g, "") ?? "" };
  }
  const pageCount = (sha: string) => prisma.page.count({ where: { spaceId, content: { path: ["sha256"], equals: sha } } });

  try {
    // ---- UP-01 single 直传：init→presign PUT→complete→内容寻址键 + 字节可用 ----
    const init1 = trackSession(await svc.init(adminUser, { filename: "note.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId } as any));
    const p1 = await putPresigned(init1.parts[0].presignedUrl, textBuf);
    const c1 = await call(() => svc.complete(adminUser, init1.uploadId, { sha256: textSha } as any));
    const obj1 = c1.ok ? await prisma.object.findUnique({ where: { id: c1.value.objectId } }) : null;
    const expectKey1 = objectKey(textSha, "note.txt");
    const bytes1 = obj1 ? await storage.get(obj1.storageKey).catch(() => null) : null;
    if (c1.ok) { createdPages.add(c1.value.pageId); createdObjects.add(c1.value.objectId); }
    check("UP-01 single-direct", init1.mode === "single" && init1.totalParts === 1 && p1.status === 200 && c1.ok
      && obj1?.storageKey === expectKey1 && bytes1?.equals(textBuf) && verifyCalls > 0,
      `mode=${init1.mode} put=${p1.status} complete=${c1.ok ? 200 : c1.status} key=${obj1?.storageKey} bytes=${bytes1?.equals(textBuf)}`);

    // ---- UP-18（A.5）直传建页同事务 bump sync_seq：离线增量同步可见 ----
    const seq1 = c1.ok ? await prisma.page.findUnique({ where: { id: c1.value.pageId }, select: { syncSeq: true } }) : null;
    const spaceSeq1 = await prisma.space.findUnique({ where: { id: spaceId }, select: { syncSeq: true } });
    check("UP-18 complete-bumps-sync-seq", !!seq1 && seq1.syncSeq > 0n && spaceSeq1!.syncSeq >= seq1.syncSeq,
      `pageSeq=${seq1?.syncSeq} spaceSeq=${spaceSeq1?.syncSeq}`);

    // ---- UP-02 3 分片 multipart：逐片 presign PUT→complete（parts ETag 自报对账）----
    const init2 = trackSession(await svc.init(adminUser, { filename: "blob.bin", mime: "application/octet-stream", size: binBuf.length, sha256: binSha, spaceId, description: "二进制夹具" } as any));
    const parts2 = [binBuf.subarray(0, PART_SIZE), binBuf.subarray(PART_SIZE, PART_SIZE * 2), binBuf.subarray(PART_SIZE * 2)];
    const etags2: { partNumber: number; etag: string }[] = [];
    let putOk2 = true;
    for (let i = 0; i < 3; i++) {
      const r = await putPresigned(init2.parts[i].presignedUrl, parts2[i]);
      if (r.status !== 200) putOk2 = false;
      etags2.push({ partNumber: i + 1, etag: r.etag });
    }
    const c2 = await call(() => svc.complete(adminUser, init2.uploadId, { sha256: binSha, parts: etags2 } as any));
    const obj2 = c2.ok ? await prisma.object.findUnique({ where: { id: c2.value.objectId } }) : null;
    const bytes2 = obj2 ? await storage.get(obj2.storageKey).catch(() => null) : null;
    if (c2.ok) { createdPages.add(c2.value.pageId); createdObjects.add(c2.value.objectId); }
    check("UP-02 multipart-3-parts", init2.mode === "multipart" && init2.totalParts === 3 && putOk2 && c2.ok && bytes2?.equals(binBuf),
      `mode=${init2.mode} parts=${init2.totalParts} putOk=${putOk2} complete=${c2.ok ? 200 : c2.status} assembled=${bytes2?.equals(binBuf)}`);

    // ---- UP-03 GET 恢复只补缺失片：先传 1/3，GET 标 confirmed，重签缺失片 2，补传后 complete ----
    const bin3 = Buffer.concat([randomBytes(16), Buffer.alloc(PART_SIZE * 3 - 16)]);
    for (let i = 16; i < bin3.length; i++) bin3[i] = (i * 17 + 3) & 0xff;
    const sha3 = sha256Hex(bin3);
    const init3 = trackSession(await svc.init(adminUser, { filename: "resume.bin", mime: "application/octet-stream", size: bin3.length, sha256: sha3, spaceId, description: "续传夹具" } as any));
    const seg3 = [bin3.subarray(0, PART_SIZE), bin3.subarray(PART_SIZE, PART_SIZE * 2), bin3.subarray(PART_SIZE * 2)];
    await putPresigned(init3.parts[0].presignedUrl, seg3[0]);
    await putPresigned(init3.parts[2].presignedUrl, seg3[2]);
    const g3a = await svc.get(adminUser, init3.uploadId) as any;
    const confirmed3 = g3a.parts.filter((p: any) => p.status === "confirmed").map((p: any) => p.partNumber);
    const reSign2 = await call(() => svc.sign(adminUser, init3.uploadId, 2));
    const reSign1 = await call(() => svc.sign(adminUser, init3.uploadId, 1)); // 已确认 → 409
    if (reSign2.ok) await putPresigned(reSign2.value.presignedUrl, seg3[1]);
    const c3 = await call(() => svc.complete(adminUser, init3.uploadId, { sha256: sha3 } as any));
    if (c3.ok) { createdPages.add(c3.value.pageId); createdObjects.add(c3.value.objectId); }
    check("UP-03 resume-missing-part", confirmed3.join(",") === "1,3" && reSign2.ok && !reSign1.ok && reSign1.status === 409 && c3.ok,
      `confirmed=${confirmed3} resign2=${reSign2.ok ? 200 : reSign2.status} resign1=${reSign1.status} complete=${c3.ok ? 200 : c3.status}`);

    // ---- UP-04 错 sha256 → 422 无页 ----
    const bin4 = Buffer.concat([randomBytes(16), Buffer.alloc(2048)]);
    const wrongSha = sha256Hex(Buffer.from("not-the-actual-content"));
    const init4 = trackSession(await svc.init(adminUser, { filename: "bad.bin", mime: "application/octet-stream", size: bin4.length, sha256: wrongSha, spaceId, description: "错校验和" } as any));
    await putPresigned(init4.parts[0].presignedUrl, bin4);
    const c4 = await call(() => svc.complete(adminUser, init4.uploadId, { sha256: wrongSha } as any));
    const pages4 = await pageCount(wrongSha);
    const s4 = await prisma.uploadSession.findUnique({ where: { id: init4.uploadId } });
    check("UP-04 wrong-sha256-422", !c4.ok && c4.status === 422 && c4.code === "UPLOAD_CHECKSUM_MISMATCH" && pages4 === 0 && s4?.status === "init",
      `status=${c4.status} code=${c4.code} reason=${c4.reason} pages=${pages4} session=${s4?.status}`);

    // ---- UP-05 mime 不符 → 422（申报 image/png 实为 PDF 字节）----
    const pdfBuf = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(2048)]);
    const pdfSha = sha256Hex(pdfBuf);
    const init5 = trackSession(await svc.init(adminUser, { filename: "fake.png", mime: "image/png", size: pdfBuf.length, sha256: pdfSha, spaceId, description: "类型不符" } as any));
    await putPresigned(init5.parts[0].presignedUrl, pdfBuf);
    const c5 = await call(() => svc.complete(adminUser, init5.uploadId, { sha256: pdfSha } as any));
    const pages5 = await pageCount(pdfSha);
    check("UP-05 mime-mismatch-422", !c5.ok && c5.status === 422 && c5.code === "UPLOAD_CHECKSUM_MISMATCH" && c5.reason === "mime_mismatch" && pages5 === 0,
      `status=${c5.status} code=${c5.code} reason=${c5.reason} pages=${pages5}`);

    // ---- UP-06 过期 → 410（DB 拨老 expiresAt）----
    const init6 = trackSession(await svc.init(adminUser, { filename: "exp.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId } as any));
    await prisma.uploadSession.update({ where: { id: init6.uploadId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const g6 = await call(() => svc.get(adminUser, init6.uploadId));
    const c6 = await call(() => svc.complete(adminUser, init6.uploadId, { sha256: textSha } as any));
    check("UP-06 expired-410", !g6.ok && g6.status === 410 && g6.code === "UPLOAD_EXPIRED" && !c6.ok && c6.status === 410,
      `get=${g6.status} complete=${c6.status} code=${c6.code}`);

    // ---- UP-07 init 同键同会话 + 并发同键仅 1 会话 ----
    const idem = `probe-idem-${randomUUID()}`;
    const dto7 = { filename: "idem.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId } as any;
    const a7 = trackSession(await svc.init(adminUser, dto7, idem));
    const b7 = await svc.init(adminUser, dto7, idem);
    const idem2 = `probe-idem-conc-${randomUUID()}`;
    const conc = await Promise.all([svc.init(adminUser, dto7, idem2), svc.init(adminUser, dto7, idem2)]);
    conc.forEach((r: any) => sessionIds.add(r.uploadId));
    const concRows = await prisma.uploadSession.count({ where: { userId: admin.id, idempotencyKey: idem2 } });
    check("UP-07 idempotent-init", a7.uploadId === b7.uploadId && conc[0].uploadId === conc[1].uploadId && concRows === 1,
      `seqSame=${a7.uploadId === b7.uploadId} concSame=${conc[0].uploadId === conc[1].uploadId} concRows=${concRows}`);

    // ---- UP-08 complete 幂等仅 1 页（顺序重复 complete 返回同 pageId）----
    const txt8 = Buffer.from(`幂等正文 ${randomUUID()}\n`, "utf8");
    const sha8 = sha256Hex(txt8);
    const init8 = trackSession(await svc.init(adminUser, { filename: "idem-page.txt", mime: "text/plain", size: txt8.length, sha256: sha8, spaceId } as any));
    await putPresigned(init8.parts[0].presignedUrl, txt8);
    const c8a = await call(() => svc.complete(adminUser, init8.uploadId, { sha256: sha8 } as any));
    const c8b = await call(() => svc.complete(adminUser, init8.uploadId, { sha256: sha8 } as any));
    const pages8 = await pageCount(sha8);
    if (c8a.ok) { createdPages.add(c8a.value.pageId); createdObjects.add(c8a.value.objectId); }
    check("UP-08 complete-idempotent", c8a.ok && c8b.ok && c8a.value.pageId === c8b.value.pageId && pages8 === 1,
      `first=${c8a.ok ? 200 : c8a.status} second=${c8b.ok ? 200 : c8b.status} samePage=${c8a.ok && c8b.ok && c8a.value.pageId === c8b.value.pageId} pages=${pages8}`);

    // ---- UP-09 并发双 complete（Promise.all）仅 1 页，胜者 200 败者 409 或同 pageId ----
    const txt9 = Buffer.from(`并发正文 ${randomUUID()}\n`, "utf8");
    const sha9 = sha256Hex(txt9);
    const init9 = trackSession(await svc.init(adminUser, { filename: "race.txt", mime: "text/plain", size: txt9.length, sha256: sha9, spaceId } as any));
    await putPresigned(init9.parts[0].presignedUrl, txt9);
    const [r9a, r9b] = await Promise.all([
      call(() => svc.complete(adminUser, init9.uploadId, { sha256: sha9 } as any)),
      call(() => svc.complete(adminUser, init9.uploadId, { sha256: sha9 } as any)),
    ]);
    const pages9 = await pageCount(sha9);
    const ok9 = [r9a, r9b].filter((r) => r.ok);
    const conflict9 = [r9a, r9b].filter((r) => !r.ok && r.status === 409);
    const samePage9 = ok9.length === 2 && ok9[0].value.pageId === ok9[1].value.pageId;
    ok9.forEach((r) => { createdPages.add(r.value.pageId); createdObjects.add(r.value.objectId); });
    check("UP-09 concurrent-complete-one-page", pages9 === 1 && ((ok9.length === 1 && conflict9.length === 1) || samePage9),
      `pages=${pages9} ok=${ok9.length} conflict=${conflict9.length} samePage=${samePage9}`);

    // ---- UP-10 卡死 completing 清扫回置 init 后重试仅 1 页 ----
    const txt10 = Buffer.from(`卡死恢复 ${randomUUID()}\n`, "utf8");
    const sha10 = sha256Hex(txt10);
    const init10 = trackSession(await svc.init(adminUser, { filename: "stuck.txt", mime: "text/plain", size: txt10.length, sha256: sha10, spaceId } as any));
    await putPresigned(init10.parts[0].presignedUrl, txt10);
    // 模拟上一次 complete 崩在 completing：租约拨老 2h（> 1h 阈值）。
    await prisma.$executeRaw`UPDATE upload_sessions SET status='completing', completing_at = now() - interval '2 hours' WHERE id = ${init10.uploadId}::uuid`;
    const sw10 = await svc.sweep();
    const s10 = await prisma.uploadSession.findUnique({ where: { id: init10.uploadId } });
    const c10 = await call(() => svc.complete(adminUser, init10.uploadId, { sha256: sha10 } as any));
    const pages10 = await pageCount(sha10);
    if (c10.ok) { createdPages.add(c10.value.pageId); createdObjects.add(c10.value.objectId); }
    check("UP-10 stuck-completing-sweep-retry", sw10.completingReset >= 1 && s10?.status === "init" && c10.ok && pages10 === 1,
      `reset=${sw10.completingReset} afterSweep=${s10?.status} retry=${c10.ok ? 200 : c10.status} pages=${pages10}`);

    // ---- UP-11 过期租约提交被 fencing 拒绝：钩子模拟清扫先回置，在途路后置态→事务回滚无页 ----
    const txt11 = Buffer.from(`fencing 正文 ${randomUUID()}\n`, "utf8");
    const sha11 = sha256Hex(txt11);
    const init11 = trackSession(await svc.init(adminUser, { filename: "fence.txt", mime: "text/plain", size: txt11.length, sha256: sha11, spaceId } as any));
    await putPresigned(init11.parts[0].presignedUrl, txt11);
    const origGetStream = storage.getStream.bind(storage);
    let hooked = false;
    storage.getStream = async (k: string, range?: any) => {
      if (!hooked) {
        hooked = true;
        // 在途 complete 已抢占 completing+租约；此刻清扫把租约回置（模拟超时误回置）。
        await prisma.$executeRaw`UPDATE upload_sessions SET status='init', completing_at=NULL WHERE id = ${init11.uploadId}::uuid AND status='completing'`;
      }
      return origGetStream(k, range);
    };
    const c11 = await call(() => svc.complete(adminUser, init11.uploadId, { sha256: sha11 } as any));
    storage.getStream = origGetStream;
    const pages11 = await pageCount(sha11);
    const s11 = await prisma.uploadSession.findUnique({ where: { id: init11.uploadId } });
    // 回置后干净重试：re-copy 幂等，仅建 1 页。
    const c11b = await call(() => svc.complete(adminUser, init11.uploadId, { sha256: sha11 } as any));
    const pages11b = await pageCount(sha11);
    if (c11b.ok) { createdPages.add(c11b.value.pageId); createdObjects.add(c11b.value.objectId); }
    check("UP-11 fencing-rollback-no-page", hooked && !c11.ok && c11.status === 409 && c11.code === "CONFLICT" && pages11 === 0 && s11?.status === "init" && c11b.ok && pages11b === 1,
      `hooked=${hooked} fenced=${c11.status}/${c11.code} pagesAfterFence=${pages11} session=${s11?.status} retry=${c11b.ok ? 200 : c11b.status} pagesAfterRetry=${pages11b}`);

    // ---- UP-12 复用支路：同 sha256 二次上传 deduped，临时键事务后才删 ----
    const init12 = trackSession(await svc.init(adminUser, { filename: "note.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId } as any));
    const tempKey12 = init12.objectKey;
    await putPresigned(init12.parts[0].presignedUrl, textBuf);
    const tempBefore = store.has(tempKey12);
    const c12 = await call(() => svc.complete(adminUser, init12.uploadId, { sha256: textSha } as any));
    const tempAfter = store.has(tempKey12);
    const pages12 = await pageCount(textSha);
    if (c12.ok) { createdPages.add(c12.value.pageId); createdObjects.add(c12.value.objectId); }
    check("UP-12 dedup-reuse-temp-after-commit", c12.ok && c12.value.deduped === true && tempBefore && !tempAfter && pages12 === 2,
      `deduped=${c12.ok && c12.value.deduped} tempBefore=${tempBefore} tempAfter=${tempAfter} pages=${pages12}`);

    // ---- UP-13 中止回收临时对象，不删已建页 ----
    const init13 = trackSession(await svc.init(adminUser, { filename: "abort.bin", mime: "application/octet-stream", size: binBuf.length, sha256: binSha, spaceId, description: "中止夹具" } as any));
    await putPresigned(init13.parts[0].presignedUrl, binBuf.subarray(0, PART_SIZE));
    const tempKey13 = init13.objectKey;
    await svc.abort(adminUser, init13.uploadId);
    const s13 = await prisma.uploadSession.findUnique({ where: { id: init13.uploadId } });
    const mp13 = multiparts.has(init13.minioUploadId ?? "");
    // 已建页（UP-01）中止不删页。
    const del1 = await call(() => svc.abort(adminUser, init1.uploadId));
    const page1Alive = await prisma.page.findUnique({ where: { id: (c1 as any).value.pageId } });
    check("UP-13 abort-recycle", s13?.status === "aborted" && !store.has(tempKey13) && !mp13 && del1.ok && !!page1Alive,
      `status=${s13?.status} tempGone=${!store.has(tempKey13)} mpGone=${!mp13} completedAbort=${del1.ok ? 204 : del1.status} pageAlive=${!!page1Alive}`);

    // ---- UP-14 跨用户 403/404 + 任意 objectKey 拒绝 ----
    const outInit = await call(() => svc.init(outUser, { filename: "x.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId } as any));
    const outGet = await call(() => svc.get(outUser, init1.uploadId));
    const outComplete = await call(() => svc.complete(outUser, init1.uploadId, { sha256: textSha } as any));
    // objectKey 服务端生成：init 不接受客户端 objectKey 字段（DTO 无该列），临时键形如 tmp/{uuid}。
    const keyShape = /^tmp\/[0-9a-f-]{36}$/.test(init1.objectKey);
    check("UP-14 cross-user-and-key", !outInit.ok && outInit.status === 403 && !outGet.ok && outGet.status === 404 && !outComplete.ok && outComplete.status === 404 && keyShape,
      `outInit=${outInit.status} outGet=${outGet.status} outComplete=${outComplete.status} tempKeyShape=${keyShape}`);

    // ---- UP-15 清扫任务：过期 init 置 expired + 回收；终态残留临时键删除 ----
    const init15 = trackSession(await svc.init(adminUser, { filename: "sweep.bin", mime: "application/octet-stream", size: binBuf.length, sha256: binSha, spaceId, description: "清扫夹具" } as any));
    await putPresigned(init15.parts[0].presignedUrl, binBuf.subarray(0, PART_SIZE));
    await prisma.uploadSession.update({ where: { id: init15.uploadId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // 人为给一个终态会话留残留临时键，验证清扫删键。
    const residualKey = `tmp/${uuidv7()}`;
    store.set(residualKey, Buffer.from("residual"));
    await prisma.uploadSession.update({ where: { id: init13.uploadId }, data: { objectKey: residualKey } });
    const sw15 = await svc.sweep();
    const s15 = await prisma.uploadSession.findUnique({ where: { id: init15.uploadId } });
    check("UP-15 sweep-expired-residual", sw15.expired >= 1 && s15?.status === "expired" && !store.has(init15.objectKey) && sw15.tempCleaned >= 1 && !store.has(residualKey),
      `expired=${sw15.expired} status=${s15?.status} tempGone=${!store.has(init15.objectKey)} cleaned=${sw15.tempCleaned} residualGone=${!store.has(residualKey)}`);

    // ---- UP-16 Redis 关停仍仅建 1 页（DB 状态机权威，入队失败不阻塞建页）----
    const txt16 = Buffer.from(`Redis 关停 ${randomUUID()}\n`, "utf8");
    const sha16 = sha256Hex(txt16);
    const init16 = trackSession(await svc.init(adminUser, { filename: "redis-down.txt", mime: "text/plain", size: txt16.length, sha256: sha16, spaceId } as any));
    await putPresigned(init16.parts[0].presignedUrl, txt16);
    docker("kill", redisContainer); // 运行中故障（死 Redis 启动会卡 bootstrap）
    await sleep(500);
    // complete 的 DB 事务先提交（建页+completed），随后入队因 Redis  down 悬挂；以 DB 为权威断言。
    const pending16 = svc.complete(adminUser, init16.uploadId, { sha256: sha16 } as any).catch(() => null);
    await Promise.race([pending16, sleep(4000)]);
    const s16 = await prisma.uploadSession.findUnique({ where: { id: init16.uploadId } });
    const pages16 = await pageCount(sha16);
    if (s16?.pageId) createdPages.add(s16.pageId);
    // 第二次 complete：status=completed → 立即幂等返回同 pageId（不经入队）。
    const c16b = await call(() => svc.complete(adminUser, init16.uploadId, { sha256: sha16 } as any));
    check("UP-16 redis-down-one-page", s16?.status === "completed" && !!s16?.pageId && pages16 === 1 && c16b.ok && c16b.value.pageId === s16?.pageId,
      `status=${s16?.status} pages=${pages16} second=${c16b.ok ? 200 : c16b.status} samePage=${c16b.ok && c16b.value.pageId === s16?.pageId}`);

    // 恢复独立 Redis，供后续 API 子进程 bootstrap（死 Redis 启动会卡住）。
    docker("start", redisContainer);
    for (let i = 0; i < 20; i++) { if (docker("exec", redisContainer, "redis-cli", "ping").stdout?.trim() === "PONG") break; await sleep(500); }

    // ---- HTTP 契约：独立 API(4013，minio) 子进程 ----
    const mkBearer = async (userId: string) => {
      const token = newToken();
      const id = uuidv7();
      await prisma.deviceSession.create({ data: { id, userId, familyId: uuidv7(), platform: "android", accessTokenHash: hashToken(token), accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 86_400_000) } });
      return { token, deviceId: id };
    };
    const bAdmin = await mkBearer(admin.id);
    const bOut = await mkBearer(outId);
    const deviceIds = [bAdmin.deviceId, bOut.deviceId];
    const childEnv = { ...process.env, PORT: String(API_PORT), REDIS_URL, DATABASE_URL: DB, KH_HOST_IP: HOST_IP, STORAGE_DRIVER: "minio", MINIO_ENDPOINT: S3_ENDPOINT, MINIO_ACCESS_KEY: ACCESS, MINIO_SECRET_KEY: SECRET, MINIO_BUCKET: BUCKET, KH_UPLOAD_PART_SIZE: String(PART_SIZE) };
    const childFd = fs.openSync(childLog, "w");
    child = spawn(process.execPath, ["dist/main.js"], { cwd: path.join(ROOT, "apps/api"), env: childEnv, stdio: ["ignore", childFd, childFd] });
    let up = false;
    for (let i = 0; i < 75; i++) {
      await sleep(2000);
      if (child.exitCode !== null) break;
      try { const h = await fetch(`http://127.0.0.1:${API_PORT}/health`, { signal: AbortSignal.timeout(1500) }); if (h.status === 200) { up = true; break; } } catch { /* 未就绪 */ }
    }
    fs.closeSync(childFd);
    const HBASE = `http://127.0.0.1:${API_PORT}/api/v1`;
    const ah = (t: string) => ({ "content-type": "application/json", authorization: `Bearer ${t}` });
    let httpCfg: any = null, httpInit: any = null, httpComplete: any = null, httpOut = 0, httpBad = 0;
    if (up) {
      httpCfg = await (await fetch(`${HBASE}/client/config`)).json();
      const ir = await fetch(`${HBASE}/uploads/init`, { method: "POST", headers: ah(bAdmin.token), body: JSON.stringify({ filename: "http.txt", mime: "text/plain", size: textBuf.length, sha256: textSha, spaceId }) });
      httpInit = await ir.json();
      if (httpInit.uploadId) {
        sessionIds.add(httpInit.uploadId);
        await putPresigned(httpInit.parts[0].presignedUrl, textBuf);
        const cr = await fetch(`${HBASE}/uploads/${httpInit.uploadId}/complete`, { method: "POST", headers: ah(bAdmin.token), body: JSON.stringify({ sha256: textSha }) });
        httpComplete = { status: cr.status, body: await cr.json() };
        if (httpComplete.body?.pageId) createdPages.add(httpComplete.body.pageId);
        if (httpComplete.body?.objectId) createdObjects.add(httpComplete.body.objectId);
        const og = await fetch(`${HBASE}/uploads/${httpInit.uploadId}`, { headers: ah(bOut.token) });
        httpOut = og.status;
      }
      const bad = await fetch(`${HBASE}/uploads/init`, { method: "POST", headers: ah(bAdmin.token), body: JSON.stringify({ filename: "x.txt", mime: "text/plain", size: 10, sha256: "zzz", spaceId }) });
      httpBad = bad.status;
    }
    check("HTTP-01 minio-config-resumable", up && httpCfg?.capabilities?.resumableUpload === true, `up=${up} resumable=${httpCfg?.capabilities?.resumableUpload}`);
    check("HTTP-02 init-complete-200", up && httpInit?.mode === "single" && httpComplete?.status === 200 && !!httpComplete?.body?.pageId, `init=${httpInit?.mode} complete=${httpComplete?.status} page=${!!httpComplete?.body?.pageId}`);
    check("HTTP-03 cross-user-404", up && httpOut === 404, `outGet=${httpOut}`);
    check("HTTP-04 bad-sha256-400", up && httpBad === 400, `badInit=${httpBad}`);

    // ---- fs 降级支路：现网 :4000（fs 驱动）resumableUpload=false ----
    let fsCfg: any = null;
    try { fsCfg = await (await fetch("http://127.0.0.1:4000/api/v1/client/config", { signal: AbortSignal.timeout(3000) })).json(); } catch { /* 现网未起 */ }
    check("UP-17 fs-driver-resumable-false", fsCfg?.capabilities?.resumableUpload === false, `fsResumable=${fsCfg?.capabilities?.resumableUpload}`);

    // 清理设备会话（HTTP 夹具）。
    await prisma.deviceSession.deleteMany({ where: { id: { in: deviceIds } } }).catch(() => {});
  } finally {
    if (child) { child.kill("SIGTERM"); await sleep(1500); if (child.exitCode === null) child.kill("SIGKILL"); }
    fs.rmSync(childLog, { force: true });
    docker("rm", "-f", redisContainer);
    fakeS3.close();
    // DB 清理：页（级联 pageObject/chunks/job）→ 对象 → 会话 → 空间 → 圈外用户。
    const pageIds = [...createdPages];
    if (pageIds.length) {
      await prisma.ingestionJob.deleteMany({ where: { pageId: { in: pageIds } } }).catch(() => {});
      await prisma.pageObject.deleteMany({ where: { pageId: { in: pageIds } } }).catch(() => {});
      await prisma.page.deleteMany({ where: { id: { in: pageIds } } }).catch(() => {});
    }
    await prisma.uploadPart.deleteMany({ where: { sessionId: { in: [...sessionIds] } } }).catch(() => {});
    await prisma.uploadSession.deleteMany({ where: { id: { in: [...sessionIds] } } }).catch(() => {});
    await prisma.object.deleteMany({ where: { id: { in: [...createdObjects] } } }).catch(() => {});
    await prisma.space.delete({ where: { id: spaceId } }).catch(() => {});
    await prisma.user.delete({ where: { id: outId } }).catch(() => {});
    await app.close();
    await prisma.$disconnect();
  }

  console.log(`\nPASS=${pass} FAIL=${fail}（假 S3 验签 ${verifyCalls} 次，桶 ${BUCKET}）`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });