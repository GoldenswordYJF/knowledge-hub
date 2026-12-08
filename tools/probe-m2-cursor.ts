/**
 * M2-A A.1 游标分页 + client/config + 通用限流守卫探针。
 * 运行（WSL，API 已起）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 KH_OCR=1 KH_ASR=1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-cursor.ts
 * 夹具：123 页（3 目录 + 120 子页）、12 任务、45 通知、30 会话、120 条消息会话、第二用户；结束全清理。
 */
import "reflect-metadata";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { env } from "../apps/api/src/config/env";
import { RateLimitGuard } from "../apps/api/src/common/guards/rate-limit.guard";

const ROOT = path.resolve(__dirname, "..");
// argon2/@kh/shared 只装在 apps/api 下，探针在 tools/ 需按 apps/api 解析。
const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
const argon2: any = apiRequire("argon2");
const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };
const BASE = "http://127.0.0.1:4000/api/v1";
const ADMIN = { email: "admin@kh.local", password: "change_me_admin" };
const prisma = new PrismaService();
let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}

function redisEval(script: string) {
  spawnSync("docker", ["exec", "kh-redis", "redis-cli", "-n", "0", "EVAL", script, "0"], { encoding: "utf8" });
}
async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200 && res.status !== 201) throw new Error(`login ${email} → ${res.status}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
async function get(p: string, cookie?: string) {
  const res = await fetch(`${BASE}${p}`, { headers: cookie ? { cookie } : {} });
  let body: any = null;
  try { body = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body, headers: res.headers };
}
async function loopAll(p: string, cookie: string, maxPages = 60) {
  const out: any[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await get(`${p}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, cookie);
    if (r.status !== 200) throw new Error(`loop ${p} → ${r.status} ${JSON.stringify(r.body)}`);
    if (r.body.hasMore === false && r.body.nextCursor !== null) throw new Error("hasMore=false 但 nextCursor 非 null");
    out.push(...r.body.items);
    cursor = r.body.hasMore ? r.body.nextCursor : null;
    if (++pages > maxPages) throw new Error("翻页失控");
  } while (cursor);
  return { items: out, pages };
}
const uniq = (a: any[]) => new Set(a.map((x) => x.id)).size;
const errCode = (body: any) => body?.error?.code ?? body?.code;

(async () => {
  redisEval(`local ks=redis.call('KEYS','kh:login-rate:*'); if #ks>0 then return redis.call('DEL',unpack(ks)) end return 0`);
  redisEval(`local ks=redis.call('KEYS','kh:rate:probe-m2-cursor:*'); if #ks>0 then return redis.call('DEL',unpack(ks)) end return 0`);

  const adminCookie = await login(ADMIN.email, ADMIN.password);
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: ADMIN.email } });
  const base = Date.now() - 3_600_000;
  const at = (i: number) => new Date(base + i * 1000);

  // ---- 夹具 ----
  const user2Id = uuidv7();
  await prisma.user.create({ data: { id: user2Id, email: `probe-cursor-${user2Id}@kh.local`, name: "ProbeCursor", passwordHash: await argon2.hash("ProbeCursor!2026") } });
  const spaceId = uuidv7();
  await prisma.space.create({ data: { id: spaceId, name: "probe-m2-cursor", slug: `probe-m2-cursor-${spaceId}`, ownerId: admin.id } });
  const folders = [0, 1, 2].map((i) => ({ id: uuidv7(), position: i }));
  await prisma.page.createMany({ data: folders.map((f) => ({ id: f.id, spaceId, parentId: null, type: "note", title: `目录${f.position}`, position: f.position, createdBy: admin.id, updatedBy: admin.id })) });
  const kids = Array.from({ length: 120 }, (_, i) => ({ id: uuidv7(), position: i }));
  await prisma.page.createMany({ data: kids.map((k) => ({ id: k.id, spaceId, parentId: folders[0]!.id, type: "note", title: `页${k.position}`, position: k.position, createdBy: admin.id, updatedBy: admin.id })) });
  const jobIds = kids.slice(0, 12).map((k, i) => ({ id: uuidv7(), pageId: k.id, i }));
  await prisma.ingestionJob.createMany({ data: jobIds.map((j) => ({ id: j.id, pageId: j.pageId, kind: "rebuild", status: "ready", createdAt: at(j.i), updatedAt: at(j.i) })) });
  const noteIds = Array.from({ length: 45 }, (_, i) => ({ id: uuidv7(), i }));
  await prisma.notification.createMany({ data: noteIds.map((n) => ({ id: n.id, userId: admin.id, type: "probe.m2.cursor", payload: {}, createdAt: at(n.i) })) });
  const sessIds = Array.from({ length: 30 }, (_, i) => ({ id: uuidv7(), i }));
  await prisma.chatSession.createMany({ data: sessIds.map((s) => ({ id: s.id, userId: admin.id, title: `probe ${s.i}`, scope: {}, createdAt: at(s.i), updatedAt: at(s.i) })) });
  const msgSessionId = uuidv7();
  await prisma.chatSession.create({ data: { id: msgSessionId, userId: admin.id, title: "probe messages", scope: {} } });
  const msgIds = Array.from({ length: 120 }, (_, i) => ({ id: uuidv7(), i }));
  await prisma.chatMessage.createMany({ data: msgIds.map((m) => ({ id: m.id, sessionId: msgSessionId, userId: admin.id, role: m.i % 2 ? "assistant" : "user", content: `m${m.i}`, createdAt: at(m.i) })) });

  try {
    // C-01 flat 循环翻页：123 页无重漏，序=(position,id) asc
    const flat = await loopAll(`/spaces/${spaceId}/pages?flat=1&limit=100`, adminCookie);
    const expected = [...folders, ...kids].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)).map((x) => x.id);
    check("C-01 flat-loop", flat.items.length === 123 && uniq(flat.items) === 123 && flat.pages === 2 && JSON.stringify(flat.items.map((x: any) => x.id)) === JSON.stringify(expected), `items=${flat.items.length} pages=${flat.pages}`);

    // C-02 逐父循环（Admin walk 同构）：根 3 目录，F0 下 120 子页两页取满
    const root = await loopAll(`/spaces/${spaceId}/pages?limit=100`, adminCookie);
    const walkOut: any[] = [...root.items];
    let f0pages = 0;
    for (const f of root.items) {
      const r = await loopAll(`/spaces/${spaceId}/pages?parentId=${f.id}&limit=100`, adminCookie);
      walkOut.push(...r.items);
      if (f.id === folders[0]!.id) f0pages = r.pages;
    }
    check("C-02 parent-walk", root.items.length === 3 && walkOut.length === 123 && uniq(walkOut) === 123 && f0pages === 2, `root=${root.items.length} total=${walkOut.length} f0pages=${f0pages}`);

    // C-03 limit 钳制（flat 亦 ≤100）
    const clamp = await get(`/spaces/${spaceId}/pages?flat=1&limit=500`, adminCookie);
    check("C-03 limit-clamp", clamp.status === 200 && clamp.body.items.length <= 100, `items=${clamp.body.items.length}`);

    // C-04 篡改签名 → 400 VALIDATION_ERROR
    const first = await get(`/spaces/${spaceId}/pages?flat=1&limit=5`, adminCookie);
    const cur: string = first.body.nextCursor;
    const tampered = cur.slice(0, -2) + (cur.endsWith("AA") ? "BB" : "AA");
    const bad = await get(`/spaces/${spaceId}/pages?flat=1&limit=5&cursor=${encodeURIComponent(tampered)}`, adminCookie);
    check("C-04 tamper-400", bad.status === 400 && errCode(bad.body) === "VALIDATION_ERROR", `status=${bad.status} code=${errCode(bad.body)}`);

    // C-05 改过滤 → 400（flat 游标用于 parentId；parentId 换值）
    const misuse = await get(`/spaces/${spaceId}/pages?parentId=${folders[0]!.id}&limit=5&cursor=${encodeURIComponent(cur)}`, adminCookie);
    const p1 = await get(`/spaces/${spaceId}/pages?parentId=${folders[0]!.id}&limit=5`, adminCookie);
    const crossParent = await get(`/spaces/${spaceId}/pages?parentId=${folders[1]!.id}&limit=5&cursor=${encodeURIComponent(p1.body.nextCursor ?? cur)}`, adminCookie);
    check("C-05 filter-change-400", misuse.status === 400 && crossParent.status === 400, `misuse=${misuse.status} crossParent=${crossParent.status}`);

    // C-06 跨用户游标 → 400
    const user2Cookie = await login(`probe-cursor-${user2Id}@kh.local`, "ProbeCursor!2026");
    const cross = await get(`/spaces/${spaceId}/pages?flat=1&limit=5&cursor=${encodeURIComponent(cur)}`, user2Cookie);
    check("C-06 cross-user-400", cross.status === 400 && errCode(cross.body) === "VALIDATION_ERROR", `status=${cross.status} code=${errCode(cross.body)}`);

    // C-07 jobs 信封 + 签名游标循环（含夹具 12 条，全库无重）
    const jobs = await loopAll(`/jobs?limit=7`, adminCookie);
    const jobSet = new Set(jobs.items.map((j: any) => j.id));
    const jobsTamper = await get(`/jobs?limit=7&cursor=${encodeURIComponent(tampered)}`, adminCookie);
    check("C-07 jobs-envelope", jobIds.every((j) => jobSet.has(j.id)) && uniq(jobs.items) === jobs.items.length && jobsTamper.status === 400, `items=${jobs.items.length} fixtureHit=${jobIds.filter((j) => jobSet.has(j.id)).length}/12 tamper=${jobsTamper.status}`);

    // C-08 notifications 循环 + unread 保留 + 换 unread 过滤 400
    const notes = await loopAll(`/notifications?limit=20`, adminCookie);
    const noteSet = new Set(notes.items.map((n: any) => n.id));
    const nFirst = await get(`/notifications?limit=20`, adminCookie);
    const nFilter = await get(`/notifications?limit=20&unread=1&cursor=${encodeURIComponent(nFirst.body.nextCursor)}`, adminCookie);
    check("C-08 notifications", noteIds.every((n) => noteSet.has(n.id)) && typeof nFirst.body.unread === "number" && nFilter.status === 400, `items=${notes.items.length} fixtureHit=${noteIds.filter((n) => noteSet.has(n.id)).length}/45 unread=${nFirst.body.unread} filter=${nFilter.status}`);

    // C-09 sessions 循环（updatedAt desc）
    const sess = await loopAll(`/ai/sessions?limit=100`, adminCookie);
    const sessSet = new Set(sess.items.map((s: any) => s.id));
    check("C-09 sessions", sessIds.every((s) => sessSet.has(s.id)) && uniq(sess.items) === sess.items.length, `items=${sess.items.length} fixtureHit=${sessIds.filter((s) => sessSet.has(s.id)).length}/30`);

    // C-10 长会话消息循环：120 条无重漏、asc、session 字段保留
    const msgs = await loopAll(`/ai/sessions/${msgSessionId}/messages?limit=100`, adminCookie);
    const mFirst = await get(`/ai/sessions/${msgSessionId}/messages?limit=100`, adminCookie);
    const asc = msgs.items.every((m: any, i: number) => i === 0 || m.createdAt >= msgs.items[i - 1].createdAt);
    check("C-10 messages-loop", msgs.items.length === 120 && uniq(msgs.items) === 120 && msgs.pages === 2 && asc && mFirst.body.session?.id === msgSessionId, `items=${msgs.items.length} pages=${msgs.pages} asc=${asc}`);

    // C-11 client/config 公开可达、无密钥字段、能力标志与 env 一致、随切片翻 true（A.2 rangeDownload、A.3 sseResume、A.5 offlineCache）
    const cfg = await get(`/client/config`);
    const c = cfg.body ?? {};
    const caps = c.capabilities ?? {};
    const noSecrets = !JSON.stringify(c).match(/secret|password|token|key/i);
    check("C-11 client-config", cfg.status === 200 && c.apiVersion === "v1" && typeof c.minAppVersion === "string" && c.upload?.partSize === 8388608 && c.upload?.sessionHours === 24 && c.upload?.maxBytes > 0 && c.upload?.singleLimit === c.upload?.maxBytes && caps.push === false && caps.offlineCache === true && caps.resumableUpload === false && caps.rangeDownload === true && caps.sseResume === true && caps.ocr === (process.env.KH_OCR === "1") && caps.asr === (process.env.KH_ASR === "1") && noSecrets, `status=${cfg.status} ocr=${caps.ocr} asr=${caps.asr} maxBytes=${c.upload?.maxBytes}`);

    // C-12 通用限流守卫：滑动窗口 3/2s，第 4 次 429+Retry-After，窗口过后放行
    const G = RateLimitGuard({ name: "probe-m2-cursor", max: 3, windowSeconds: 2 });
    const g = new G();
    const mkCtx = () => {
      const headers: Record<string, string> = {};
      const ctx: any = { switchToHttp: () => ({ getRequest: () => ({ user: { id: "probe-user" }, ip: "127.0.0.1", socket: {} }), getResponse: () => ({ setHeader: (k: string, v: string) => { headers[k] = v; } }) }) };
      return { ctx, headers };
    };
    const results: boolean[] = [];
    let denied: any = null;
    let denyHeaders: Record<string, string> = {};
    for (let i = 0; i < 4; i++) {
      const { ctx, headers } = mkCtx();
      try { results.push(await g.canActivate(ctx)); } catch (e: any) { denied = e; denyHeaders = headers; results.push(false); }
    }
    await new Promise((r) => setTimeout(r, 2200));
    const { ctx: ctx2 } = mkCtx();
    const after = await g.canActivate(ctx2);
    await g.onModuleDestroy();
    check("C-12 rate-guard", results.slice(0, 3).every(Boolean) && results[3] === false && denied?.status === 429 && denied?.response?.code === "RATE_LIMITED" && Number(denyHeaders["Retry-After"]) >= 1 && after === true, `first3=${results.slice(0, 3)} 4th=${denied?.status} retryAfter=${denyHeaders["Retry-After"]} afterWindow=${after}`);

    // C-13 Redis 不可用 → best-effort 放行（登录路 fail-closed 不受影响）
    const realRedis = env.redisUrl;
    (env as any).redisUrl = "redis://127.0.0.1:9";
    const G2 = RateLimitGuard({ name: "probe-m2-cursor-down", max: 1, windowSeconds: 60 });
    const g2 = new G2();
    const { ctx: ctx3 } = mkCtx();
    const downPass = await g2.canActivate(ctx3);
    await g2.onModuleDestroy();
    (env as any).redisUrl = realRedis;
    check("C-13 redis-down-pass", downPass === true, `pass=${downPass}`);

    // C-14 生产模式 dev 常量 APP_SECRET → 启动报错
    const envCopy: Record<string, string> = { ...(process.env as Record<string, string>), NODE_ENV: "production", DATABASE_URL: "postgresql://probe:probe@localhost:5432/probe" };
    delete envCopy.APP_SECRET;
    const prod = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(ROOT, "apps/api/dist/config/env.js"))})`], { env: envCopy, encoding: "utf8" });
    check("C-14 prod-secret-reject", prod.status !== 0 && /APP_SECRET/.test(prod.stderr), `exit=${prod.status}`);
  } finally {
    await prisma.chatMessage.deleteMany({ where: { sessionId: msgSessionId } });
    await prisma.chatSession.deleteMany({ where: { id: { in: [...sessIds.map((s) => s.id), msgSessionId] } } });
    await prisma.notification.deleteMany({ where: { id: { in: noteIds.map((n) => n.id) } } });
    await prisma.ingestionJob.deleteMany({ where: { id: { in: jobIds.map((j) => j.id) } } });
    await prisma.page.deleteMany({ where: { spaceId, parentId: { not: null } } });
    await prisma.page.deleteMany({ where: { spaceId } });
    await prisma.space.delete({ where: { id: spaceId } });
    await prisma.user.delete({ where: { id: user2Id } });
    redisEval(`local ks=redis.call('KEYS','kh:rate:probe-m2-cursor*'); if #ks>0 then return redis.call('DEL',unpack(ks)) end return 0`);
    await prisma.$disconnect();
  }
  console.log(`PASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });