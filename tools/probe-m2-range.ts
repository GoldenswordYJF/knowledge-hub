/**
 * M2-A A.2 Range/206 流式下载探针。
 * 运行（WSL，API 已起）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-range.ts
 * 夹具：100003 字节二进制对象 + 32MiB 大对象 + PNG 预览对象 + 第二用户；结束全清理（含存储字节）。
 */
import "reflect-metadata";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { env } from "../apps/api/src/config/env";
import { FsStorage } from "../apps/api/src/storage/fs.storage";

const ROOT = path.resolve(__dirname, "..");
const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
const argon2: any = apiRequire("argon2");
const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };
const BASE = "http://127.0.0.1:4000/api/v1";
const ADMIN = { email: "admin@kh.local", password: "change_me_admin" };
const prisma = new PrismaService();
const storage = new FsStorage(env.storage.fsRoot);
let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}

async function login(email: string, password: string): Promise<string> {
  // 连跑时清登录限流键（与 probe-m2-cursor 同法），避免 429 假失败
  spawnSync("docker", ["exec", "kh-redis", "redis-cli", "-n", "0", "EVAL",
    "local ks=redis.call('KEYS','kh:login-rate:*'); if #ks>0 then return redis.call('DEL',unpack(ks)) end return 0", "0"], { encoding: "utf8" });
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200 && res.status !== 201) throw new Error(`login ${email} → ${res.status}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

const SMALL_SIZE = 100_003;
// 随机前缀保证 sha256 每运行唯一，不撞既有内容寻址对象
const small = Buffer.concat([randomBytes(16), Buffer.alloc(SMALL_SIZE - 16)]);
for (let i = 16; i < SMALL_SIZE; i++) small[i] = (i * 31 + 7) & 0xff;
const smallSha = sha256Hex(small);
const smallKey = `source/${smallSha}.bin`;

const BIG_SIZE = 32 * 1024 * 1024;
const big = Buffer.concat([randomBytes(16), Buffer.alloc(BIG_SIZE - 16)]);
for (let i = 16; i < BIG_SIZE; i++) big[i] = (i * 17 + 3) & 0xff;
const bigSha = sha256Hex(big);
const bigKey = `source/${bigSha}.bin`;

// 1x1 PNG + 随机尾缀（字节流探针不渲染，尾缀保 sha 唯一）
const png = Buffer.concat([Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
), randomBytes(8)]);
const pngSha = sha256Hex(png);
const pngKey = `source/${pngSha}.png`;

const ids = {
  spaceId: uuidv7(), pageId: uuidv7(), page2Id: uuidv7(),
  objId: uuidv7(), bigObjId: uuidv7(), pngObjId: uuidv7(),
  userId: uuidv7(),
};
const EMAIL2 = `probe-range-${ids.userId}@kh.local`;

async function get(cookie: string, url: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}${url}`, { headers: { cookie, ...headers } });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, body };
}

(async () => {
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: ADMIN.email } });
  await storage.put(smallKey, small);
  await storage.put(bigKey, big);
  await storage.put(pngKey, png);
  await prisma.space.create({ data: { id: ids.spaceId, name: "M2 Range 夹具", slug: `m2-range-${ids.spaceId}`, ownerId: admin.id } });
  const pageData = (id: string, title: string) => ({
    id, spaceId: ids.spaceId, parentId: null, type: "file", title, position: 0,
    content: { filename: title }, createdBy: admin.id, updatedBy: admin.id,
  });
  await prisma.page.create({ data: pageData(ids.pageId, "range-sample.bin") });
  await prisma.page.create({ data: pageData(ids.page2Id, "range-empty.bin") });
  await prisma.object.createMany({ data: [
    { id: ids.objId, sha256: smallSha, mime: "application/octet-stream", size: BigInt(SMALL_SIZE), storageKey: smallKey, kind: "source", createdBy: admin.id },
    { id: ids.bigObjId, sha256: bigSha, mime: "application/octet-stream", size: BigInt(BIG_SIZE), storageKey: bigKey, kind: "source", createdBy: admin.id },
    { id: ids.pngObjId, sha256: pngSha, mime: "image/png", size: BigInt(png.byteLength), storageKey: pngKey, kind: "source", createdBy: admin.id },
  ] });
  await prisma.pageObject.createMany({ data: [
    { pageId: ids.pageId, objectId: ids.objId, role: "source" },
    { pageId: ids.pageId, objectId: ids.bigObjId, role: "source" },
    { pageId: ids.pageId, objectId: ids.pngObjId, role: "source" },
  ] });
  await prisma.user.create({ data: {
    id: ids.userId, email: EMAIL2, name: "Range Outsider",
    passwordHash: await argon2.hash("ProbeRange!2026"), status: "active", kind: "member",
  } });

  const cookie = await login(ADMIN.email, ADMIN.password);
  const cookie2 = await login(EMAIL2, "ProbeRange!2026");
  const dl = `/pages/${ids.pageId}/objects/${ids.objId}/download`;
  const etag = `"${smallSha}"`;

  // RG-01 无 Range → 200 整文件
  const r1 = await get(cookie, dl);
  check("RG-01", r1.status === 200 && r1.body.equals(small)
    && r1.headers.get("accept-ranges") === "bytes"
    && r1.headers.get("etag") === etag
    && r1.headers.get("content-length") === String(SMALL_SIZE)
    && r1.headers.get("cache-control") === "no-store"
    && r1.headers.get("x-content-type-options") === "nosniff",
    `status=${r1.status} len=${r1.body.length} accept-ranges=${r1.headers.get("accept-ranges")}`);

  // RG-02 中段 206
  const r2 = await get(cookie, dl, { range: "bytes=100-199" });
  check("RG-02", r2.status === 206 && r2.body.equals(small.subarray(100, 200))
    && r2.headers.get("content-range") === `bytes 100-199/${SMALL_SIZE}`
    && r2.headers.get("content-length") === "100",
    `status=${r2.status} cr=${r2.headers.get("content-range")} len=${r2.body.length}`);

  // RG-03 开区间 N-
  const r3 = await get(cookie, dl, { range: "bytes=99900-" });
  check("RG-03", r3.status === 206 && r3.body.equals(small.subarray(99900))
    && r3.headers.get("content-range") === `bytes 99900-${SMALL_SIZE - 1}/${SMALL_SIZE}`,
    `status=${r3.status} len=${r3.body.length}`);

  // RG-04 后缀 -N
  const r4 = await get(cookie, dl, { range: "bytes=-500" });
  check("RG-04", r4.status === 206 && r4.body.equals(small.subarray(SMALL_SIZE - 500))
    && r4.headers.get("content-range") === `bytes ${SMALL_SIZE - 500}-${SMALL_SIZE - 1}/${SMALL_SIZE}`,
    `status=${r4.status} len=${r4.body.length}`);

  // RG-05 start>=size → 416
  const r5 = await get(cookie, dl, { range: `bytes=${SMALL_SIZE}-` });
  check("RG-05", r5.status === 416 && r5.headers.get("content-range") === `bytes */${SMALL_SIZE}`,
    `status=${r5.status} cr=${r5.headers.get("content-range")}`);

  // RG-06 start>end → 416
  const r6 = await get(cookie, dl, { range: "bytes=200-100" });
  check("RG-06", r6.status === 416, `status=${r6.status}`);

  // RG-07 后缀 -0 → 416
  const r7 = await get(cookie, dl, { range: "bytes=-0" });
  check("RG-07", r7.status === 416, `status=${r7.status}`);

  // RG-08 If-Range 匹配→206 / 不匹配→200 整文件
  const r8a = await get(cookie, dl, { range: "bytes=0-99", "if-range": etag });
  const r8b = await get(cookie, dl, { range: "bytes=0-99", "if-range": '"stale-etag"' });
  check("RG-08", r8a.status === 206 && r8a.body.length === 100 && r8b.status === 200 && r8b.body.equals(small),
    `match=${r8a.status} mismatch=${r8b.status} mismatchLen=${r8b.body.length}`);

  // RG-09 多段/语法无效 → 忽略回 200
  const r9a = await get(cookie, dl, { range: "bytes=0-1,5-6" });
  const r9b = await get(cookie, dl, { range: "bytes=abc" });
  check("RG-09", r9a.status === 200 && r9a.body.equals(small) && r9b.status === 200 && r9b.body.equals(small),
    `multi=${r9a.status} invalid=${r9b.status}`);

  // RG-10 end 越界钳制
  const r10 = await get(cookie, dl, { range: `bytes=0-${SMALL_SIZE + 500}` });
  check("RG-10", r10.status === 206 && r10.body.equals(small)
    && r10.headers.get("content-range") === `bytes 0-${SMALL_SIZE - 1}/${SMALL_SIZE}`,
    `status=${r10.status} cr=${r10.headers.get("content-range")}`);

  // RG-11 无权用户 → 404
  const r11 = await get(cookie2, dl);
  check("RG-11", r11.status === 404, `status=${r11.status}`);

  // RG-12 preview Range 206；非预览类型 preview 415（既有语义）
  const pv = `/pages/${ids.pageId}/objects/${ids.pngObjId}/preview`;
  const r12a = await get(cookie, pv, { range: "bytes=0-99" });
  const r12b = await get(cookie, `/pages/${ids.pageId}/objects/${ids.objId}/preview`);
  check("RG-12", r12a.status === 206 && r12a.body.equals(png.subarray(0, 100)) && r12b.status === 415,
    `pngRange=${r12a.status} binPreview=${r12b.status}`);

  // RG-13 大文件端口级流式：独立子进程（--expose-gc）纯净度量，32MiB 过流计数，
  // GC 后活内存（external+heap）不随文件涨。进程内 RSS/external 受探针自身活动与分配器保留干扰，不可作判据。
  const CHILD = `
const { Writable } = require("node:stream");
const { FsStorage } = require(process.env.PROBE_FS_MODULE);
const s = new FsStorage(process.env.PROBE_FS_ROOT);
(async () => {
  const stream = await s.getStream(process.env.PROBE_KEY);
  global.gc();
  const m0 = process.memoryUsage();
  let n = 0, first = 0;
  const sink = new Writable({ write(c, e, cb) { if (!first) first = c.length; n += c.length; cb(); } });
  stream.pipe(sink);
  sink.on("finish", () => {
    // 单次 gc 后 V8 external 计量仍留 ~10MiB 未回收垃圾（对照实验实测）；setImmediate + 双次 gc 归零
    setImmediate(() => {
      global.gc(); global.gc();
      const m1 = process.memoryUsage();
      console.log(JSON.stringify({ n, first, delta: m1.external - m0.external + m1.heapUsed - m0.heapUsed }));
    });
  });
})().catch((e) => { console.error(e); process.exit(1); });
`;
  const child = spawnSync(process.execPath, ["--expose-gc", "-e", CHILD], {
    encoding: "utf8",
    env: {
      ...process.env,
      PROBE_FS_MODULE: path.join(ROOT, "apps/api/dist/storage/fs.storage.js"),
      PROBE_FS_ROOT: path.resolve(env.storage.fsRoot),
      PROBE_KEY: bigKey,
    },
  });
  let mem = { n: 0, first: 0, delta: Infinity };
  try { mem = JSON.parse(child.stdout.trim()); } catch { /* 子进程失败按 FAIL 计 */ }
  check("RG-13", child.status === 0 && mem.n === BIG_SIZE && mem.first <= 65536 && mem.delta < 8 * 1024 * 1024,
    `counted=${mem.n} firstChunk=${mem.first} liveDeltaMiB=${(mem.delta / 1048576).toFixed(1)} childRc=${child.status}`);

  // RG-14 大文件 HTTP 206 首 1MiB 逐字节一致
  const r14 = await get(cookie, `/pages/${ids.pageId}/objects/${ids.bigObjId}/download`, { range: "bytes=0-1048575" });
  check("RG-14", r14.status === 206 && r14.body.equals(big.subarray(0, 1048576))
    && r14.headers.get("content-range") === `bytes 0-1048575/${BIG_SIZE}`,
    `status=${r14.status} len=${r14.body.length}`);

  // RG-15 client/config rangeDownload=true
  const cfgRes = await fetch(`${BASE}/client/config`);
  const cfg = await cfgRes.json() as { capabilities: { rangeDownload: boolean } };
  check("RG-15", cfgRes.status === 200 && cfg.capabilities.rangeDownload === true,
    `status=${cfgRes.status} rangeDownload=${cfg.capabilities.rangeDownload}`);

  // RG-16 IDOR：对象挂在 page1，经 page2 请求 → 404
  const r16 = await get(cookie, `/pages/${ids.page2Id}/objects/${ids.objId}/download`);
  check("RG-16", r16.status === 404, `status=${r16.status}`);

  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => {
  await prisma.pageObject.deleteMany({ where: { pageId: { in: [ids.pageId, ids.page2Id] } } }).catch(() => {});
  await prisma.page.deleteMany({ where: { spaceId: ids.spaceId } }).catch(() => {});
  await prisma.object.deleteMany({ where: { id: { in: [ids.objId, ids.bigObjId, ids.pngObjId] } } }).catch(() => {});
  await prisma.space.delete({ where: { id: ids.spaceId } }).catch(() => {});
  await prisma.user.delete({ where: { id: ids.userId } }).catch(() => {});
  await storage.remove(smallKey).catch(() => {});
  await storage.remove(bigKey).catch(() => {});
  await storage.remove(pngKey).catch(() => {});
  await prisma.$disconnect();
});