/**
 * M2-A A.5 离线增量同步探针（契约 04 §5.11）。
 * 运行（WSL）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-sync.ts
 * 前置：apps/api/dist 已编译；docker 可用（独立 Redis 6392）。
 *
 * 架构：进程内 Nest 上下文（dist .js，tsx 不 emit 装饰器元数据）直调各写路服务 + SyncService，
 * 逐 bump 点断言 seq/墓碑；另起独立 API(4015，fs 驱动) 子进程验 HTTP 契约。
 * 安全：retention 全局 purge 只在「把 retention.days 临时改大（仅本进程内存）」后调用，
 * 保证 candidates=0，不触碰现网任何真实软删页；crawl 白名单同样只在本进程内存打桩。
 * 夹具：1 空间 + 管理员 + 空间成员 + 例外用户 + 圈外用户；结束全清理。
 */
import "reflect-metadata";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const DB = process.env.DATABASE_URL ?? "postgresql://kh:change_me_pg@localhost:5432/kh";
const HOST_IP = process.env.KH_HOST_IP ?? "172.29.64.1";
const REDIS_PORT = 6392;
const API_PORT = 4015;
const DAY = 86400_000;

let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number; code?: string; resp: any }> {
  try { return { ok: true, value: await fn() }; }
  catch (e: any) {
    const status = typeof e?.getStatus === "function" ? e.getStatus() : 0;
    const resp = typeof e?.getResponse === "function" ? e.getResponse() : {};
    return { ok: false, status, code: resp?.code, resp };
  }
}

(async () => {
  setTimeout(() => { console.error("[WATCHDOG] 420s 仍未结束，强制退出"); process.exit(3); }, 420_000).unref();

  // 1) 独立 Redis（不触碰共享 kh-redis）。
  const redisContainer = "kh-probe-sync-redis";
  docker("rm", "-f", redisContainer);
  const runR = docker("run", "-d", "--name", redisContainer, "-p", `127.0.0.1:${REDIS_PORT}:6379`, "redis:7.2-alpine");
  if (runR.status !== 0) throw new Error(`独立 Redis 启动失败: ${runR.stderr}`);
  let rUp = false;
  for (let i = 0; i < 20; i++) { if (docker("exec", redisContainer, "redis-cli", "ping").stdout?.trim() === "PONG") { rUp = true; break; } await sleep(500); }
  if (!rUp) throw new Error("独立 Redis 未就绪");
  const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;

  const storageDir = path.join(ROOT, "apps/api/probe_sync_objects");
  fs.mkdirSync(storageDir, { recursive: true });
  Object.assign(process.env, {
    NODE_ENV: "development", DATABASE_URL: DB, KH_HOST_IP: HOST_IP, REDIS_URL,
    STORAGE_DRIVER: "fs", STORAGE_FS_ROOT: storageDir,
    KH_CRAWL_ALLOW_PRIVATE: "1", KH_OCR: "0", KH_ASR: "0",
  });

  // 2) dist 导入（Nest DI 需装饰器元数据）。
  const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
  const { NestFactory } = apiRequire("@nestjs/core");
  const { Module } = apiRequire("@nestjs/common");
  const D = "../apps/api/dist";
  const { PrismaModule } = await import(`${D}/prisma/prisma.module.js`);
  const { PrismaService } = await import(`${D}/prisma/prisma.service.js`);
  const { PagesModule } = await import(`${D}/pages/pages.module.js`);
  const { PagesService } = await import(`${D}/pages/pages.service.js`);
  const { AclService } = await import(`${D}/pages/acl.service.js`);
  const { SpacesModule } = await import(`${D}/spaces/spaces.module.js`);
  const { SpacesService } = await import(`${D}/spaces/spaces.service.js`);
  const { UploadsModule } = await import(`${D}/uploads/uploads.module.js`);
  const { UploadService } = await import(`${D}/uploads/upload.service.js`);
  const { CrawlsModule } = await import(`${D}/crawls/crawls.module.js`);
  const { CrawlsService } = await import(`${D}/crawls/crawls.service.js`);
  const { RetentionModule } = await import(`${D}/retention/retention.module.js`);
  const { RetentionService } = await import(`${D}/retention/retention.service.js`);
  const { SettingsService } = await import(`${D}/settings/settings.service.js`);
  const { SyncModule } = await import(`${D}/sync/sync.module.js`);
  const { SyncService } = await import(`${D}/sync/sync.service.js`);
  const { hkdfSha256 } = await import(`${D}/common/hkdf.js`);
  const { env } = await import(`${D}/config/env.js`);
  const { hashToken, newToken } = await import(`${D}/common/session.js`);
  const argon2: any = apiRequire("argon2");
  const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };

  class ProbeModule {}
  Module({ imports: [PrismaModule, PagesModule, SpacesModule, UploadsModule, CrawlsModule, RetentionModule, SyncModule] })(ProbeModule);
  const app = await NestFactory.createApplicationContext(ProbeModule, { logger: ["error"] });
  const prisma = app.get(PrismaService);
  const pages = app.get(PagesService);
  const acl = app.get(AclService);
  const spaces = app.get(SpacesService);
  const uploads = app.get(UploadService);
  const crawls = app.get(CrawlsService);
  const retention = app.get(RetentionService);
  const settings = app.get(SettingsService);
  const sync = app.get(SyncService);
  const { IngestProducer } = await import(`${D}/queue/ingest.producer.js`);
  (app.get(IngestProducer) as any).connection?.on?.("error", () => {});

  // 只在内存打桩：白名单放行环回 IP 字面量（免 DNS）；retention.days 拉到 100 年使全局 purge candidates=0。
  const realWhitelist = settings.crawlWhitelist.bind(settings);
  const realGet = settings.get.bind(settings);
  settings.crawlWhitelist = async () => ["127.0.0.1"];
  settings.get = async () => { const s = await realGet(); return { ...s, retention: { days: 36500 } }; };

  // 3) 夹具。
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@kh.local" } });
  const U = (u: any, isAdmin = false) => ({ id: u.id, email: u.email, name: u.name, isSystemAdmin: isAdmin, kind: u.kind });
  const adminUser = U(admin, true);
  const spaceId = uuidv7();
  await prisma.space.create({ data: { id: spaceId, name: "M2 Sync 夹具", slug: `m2-sync-${spaceId}`, ownerId: admin.id } });
  const mkUser = async (label: string) => {
    const id = uuidv7();
    const email = `probe-sync-${label}-${id}@kh.local`;
    const u = await prisma.user.create({ data: { id, email, name: `Sync ${label}`, passwordHash: await argon2.hash("ProbeSync!2026"), status: "active", kind: "member" } });
    return U(u);
  };
  const member = await mkUser("member");
  const exc = await mkUser("exception");
  const out = await mkUser("outsider");
  await prisma.spaceMember.create({ data: { spaceId, userId: member.id, role: "editor" } });

  const createdPages = new Set<string>();
  const createdObjects = new Set<string>();
  const deviceIds: string[] = [];
  let child: ReturnType<typeof spawn> | null = null;
  const childLog = path.join(ROOT, "apps/api/probe_sync_4015.log");
  const track = (id: string) => { createdPages.add(id); return id; };
  const seqOf = async (pageId: string) => (await prisma.page.findUnique({ where: { id: pageId }, select: { syncSeq: true } }))!.syncSeq;
  const spaceSeq = async () => (await prisma.space.findUnique({ where: { id: spaceId }, select: { syncSeq: true } }))!.syncSeq;
  const tombOf = (pageId: string) => prisma.pageTombstone.findUnique({ where: { pageId } });
  const newNote = async (title: string, parentId?: string) => {
    const r = await pages.create(adminUser, { spaceId, title, parentId, content: { markdown: `# ${title}\n正文 ${title}` } } as any);
    return track(r.id);
  };

  try {
    // ---- 基线：建页 bump + bootstrap 快照 ----
    const pA = await newNote("甲");
    const pB = await newNote("乙");
    const pC = await newNote("丙", pA); // 子页，供子树软删/还原
    const seqA1 = await seqOf(pA);
    check("SY-01 create-bumps-seq", seqA1 > 0n && (await spaceSeq()) >= seqA1, `pageSeq=${seqA1} spaceSeq=${await spaceSeq()}`);

    const b1 = await sync.bootstrap(adminUser, { spaceId, limit: 2 });
    check("SY-02 bootstrap-snapshot-fixed", typeof b1.snapshotSeq === "string" && typeof b1.aclVersion === "string" && !Number.isNaN(Date.parse(b1.snapshotAt)) && b1.items.length === 2 && b1.hasMore === true,
      `snapshotSeq=${b1.snapshotSeq} aclVersion=${b1.aclVersion} items=${b1.items.length} hasMore=${b1.hasMore}`);
    check("SY-03 bootstrap-carries-content", (b1.items[0]!.data.content as any)?.markdown !== undefined && b1.items[0]!.op === "upsert" && b1.items[0]!.entityType === "page",
      `op=${b1.items[0]!.op} hasMarkdown=${(b1.items[0]!.data.content as any)?.markdown !== undefined}`);

    // 翻页一致性：循环至 hasMore=false，集合 == 全部可见页，无重复。
    const seen: string[] = [];
    let cur: string | null = b1.nextCursor;
    seen.push(...b1.items.map((i) => i.entityId));
    let guard = 0;
    while (cur && guard++ < 20) {
      const nb = await sync.bootstrap(adminUser, { spaceId, limit: 2, cursor: cur });
      seen.push(...nb.items.map((i) => i.entityId));
      if (nb.snapshotSeq !== b1.snapshotSeq || nb.snapshotAt !== b1.snapshotAt) { check("SY-04 snapshot-drift", false, "续页快照三元组漂移"); break; }
      cur = nb.nextCursor;
      if (!nb.hasMore) { check("SY-05 hasMore-false-null-cursor", nb.nextCursor === null, `nextCursor=${nb.nextCursor}`); break; }
    }
    const want = [pA, pB, pC].sort().join(",");
    check("SY-04 bootstrap-paging-no-dup-no-miss", new Set(seen).size === seen.length && [...seen].sort().join(",") === want,
      `seen=${seen.length} uniq=${new Set(seen).size} match=${[...seen].sort().join(",") === want}`);

    // 快照起点游标：不得重发快照内页（seq==snapshotSeq）。
    const c0 = await sync.changes(adminUser, spaceId, b1.syncCursor, undefined, "100");
    check("SY-06 snapshot-cursor-no-replay", c0.items.length === 0 && c0.hasMore === false, `items=${c0.items.length}`);

    // ---- bump 点逐路径 ----
    const before = await seqOf(pA);
    await pages.saveContent(adminUser, pA, { markdown: "# 甲\n改后正文" } as any);
    const afterSave = await seqOf(pA);
    check("SY-07 saveContent-bumps", afterSave > before, `${before}→${afterSave}`);

    const beforePatch = await seqOf(pA);
    await pages.patch(adminUser, pA, { status: "published" } as any);
    const afterPatch = await seqOf(pA);
    check("SY-08 patch-bumps", afterPatch > beforePatch, `${beforePatch}→${afterPatch}`);

    const beforeMove = await seqOf(pB);
    await acl.move(adminUser, pB, pA, 5);
    const afterMove = await seqOf(pB);
    check("SY-09 move-bumps", afterMove > beforeMove, `${beforeMove}→${afterMove}`);
    await acl.move(adminUser, pB, null, 5);
    // move 会 bump acl_version（M1 既有行为），故后续取证一律重取快照。
    const preWork = await sync.bootstrap(adminUser, { spaceId, limit: 100 });

    // worker 回写：file 页 persistExtracted（CAS revision）
    const fileBuf = Buffer.from(`同步夹具文本 ${uuidv7()}\n`, "utf8");
    const upRes = await uploads.upload(adminUser, { originalname: "sync.txt", mimetype: "text/plain", size: fileBuf.length, buffer: fileBuf } as any, { spaceId } as any);
    track(upRes.pageId); createdObjects.add(upRes.objectId);
    const upSeq = await seqOf(upRes.pageId);
    check("SY-10 upload-creates-bumped-page", upSeq > 0n, `uploadPageSeq=${upSeq}`);

    const fileRow = await prisma.page.findUniqueOrThrow({ where: { id: upRes.pageId }, select: { revision: true, content: true } });
    const okExtract = await pages.persistExtracted(upRes.pageId, fileRow.revision, { pages: [{ pageNo: 1, text: "抽取正文" }], parsed: true, parse: { engine: "probe" } } as any);
    const extractSeq = await seqOf(upRes.pageId);
    check("SY-11 persistExtracted-bumps", okExtract === true && extractSeq > upSeq, `ok=${okExtract} ${upSeq}→${extractSeq}`);

    // worker 回写：webclip persistClip / markClipFailed
    const clip = await crawls.submit(adminUser, { spaceId, urls: ["http://127.0.0.1:9/sync-clip"] });
    const clipId = clip.items[0]?.pageId;
    if (clipId) track(clipId);
    const clipSeq0 = clipId ? await seqOf(clipId) : 0n;
    check("SY-12 crawl-creates-bumped-page", !!clipId && clipSeq0 > 0n, `clipSeq=${clipSeq0} rejected=${clip.rejected.length}`);

    const clipRow = await prisma.page.findUniqueOrThrow({ where: { id: clipId! }, select: { revision: true } });
    const okClip = await pages.persistClip(clipId!, clipRow.revision, { title: "剪藏标题", content: { schema: "webclip-v1", url: "http://127.0.0.1:9/sync-clip", status: "ok", fetchedAt: new Date().toISOString(), markdown: "剪藏正文" } });
    const clipSeq1 = await seqOf(clipId!);
    check("SY-13 persistClip-bumps", okClip === true && clipSeq1 > clipSeq0, `ok=${okClip} ${clipSeq0}→${clipSeq1}`);

    const clip2 = await crawls.submit(adminUser, { spaceId, urls: ["http://127.0.0.1:9/sync-clip-fail"] });
    const clip2Id = clip2.items[0]?.pageId;
    if (clip2Id) track(clip2Id);
    const clip2Seq0 = clip2Id ? await seqOf(clip2Id) : 0n;
    await pages.markClipFailed(clip2Id!, "CRAWL_FETCH_FAILED", "探针夹具");
    const clip2Seq1 = await seqOf(clip2Id!);
    check("SY-14 markClipFailed-bumps", clip2Seq1 > clip2Seq0, `${clip2Seq0}→${clip2Seq1}`);

    // 建页/回写增量：从 preWork 快照起取 changes，应含上传页与两张剪藏页；
    // pB 的 move 发生在快照之前，故不得出现在增量里（快照边界正确性）。
    const workChanges = await sync.changes(adminUser, spaceId, preWork.syncCursor, undefined, "100");
    const workUps = workChanges.items.filter((i) => i.op === "upsert").map((i) => i.entityId);
    check("SY-18 changes-carry-upserts", workUps.includes(upRes.pageId) && workUps.includes(clipId!) && workUps.includes(clip2Id!) && !workUps.includes(pB) && workChanges.items.every((i) => i.op === "upsert"),
      `upserts=${workUps.length} upload=${workUps.includes(upRes.pageId)} clip=${workUps.includes(clipId!)} clip2=${workUps.includes(clip2Id!)} pBExcluded=${!workUps.includes(pB)}`);

    // ---- 软删子树：每后代一墓碑 ----
    const preDel = await sync.bootstrap(adminUser, { spaceId, limit: 100 });
    const seqBeforeDel = await spaceSeq();
    const affected = await acl.softDeleteSubtree(adminUser, pA);
    const tombA = await tombOf(pA);
    const tombC = await tombOf(pC);
    check("SY-15 softdelete-tombstone-per-descendant", affected === 2 && !!tombA && !!tombC && tombA!.seq === tombC!.seq && tombA!.seq > seqBeforeDel,
      `affected=${affected} tombA=${!!tombA} tombC=${!!tombC} sameSeq=${tombA?.seq === tombC?.seq}`);
    const keepDays = tombA ? (tombA.purgeAfter.getTime() - tombA.deletedAt.getTime()) / DAY : 0;
    check("SY-16 tombstone-kept-30d", keepDays >= 29.9 && keepDays <= 30.1, `keepDays=${keepDays.toFixed(3)}`);

    // ---- 还原：撤墓碑 + 新 seq ----
    const restored = await acl.restoreSubtree(adminUser, pA);
    const tombAAfter = await tombOf(pA);
    const seqAAfterRestore = await seqOf(pA);
    check("SY-19 restore-clears-tombstone-and-bumps", restored === 2 && !tombAAfter && !(await tombOf(pC)) && seqAAfterRestore > tombA!.seq,
      `restored=${restored} tombGone=${!tombAAfter} seq=${tombA!.seq}→${seqAAfterRestore}`);

    // 批量删 / 批量还原
    const bulk = await acl.softDeleteMany(adminUser, spaceId, [pA, pB]);
    const bulkTombs = !!(await tombOf(pA)) && !!(await tombOf(pB)) && !!(await tombOf(pC));
    check("SY-20 bulk-delete-tombstones", bulk.affected === 3 && bulkTombs, `affected=${bulk.affected} tombs=${bulkTombs}`);
    const bulkRestore = await acl.restoreMany(adminUser, [pA, pB]);
    check("SY-21 bulk-restore-clears-tombstones", bulkRestore.restored === 3 && !(await tombOf(pA)) && !(await tombOf(pB)) && !(await tombOf(pC)),
      `restored=${bulkRestore.restored} skipped=${bulkRestore.skipped.length}`);

    // ---- 硬 purge：墓碑仍在（页面行已删） ----
    await acl.softDeleteSubtree(adminUser, pB);
    const tombB = await tombOf(pB);
    const purge = await retention.purgeByIds([pB]);
    const gonePage = await prisma.page.findUnique({ where: { id: pB } });
    const tombBAfter = await tombOf(pB);
    check("SY-22 hardpurge-keeps-tombstone", purge.deletedPages === 1 && !gonePage && !!tombBAfter && tombBAfter!.seq === tombB!.seq,
      `deleted=${purge.deletedPages} pageGone=${!gonePage} tombKept=${!!tombBAfter} sameSeq=${tombBAfter?.seq === tombB?.seq}`);

    // changes：upsert + delete 归并翻页（limit=1 多轮），无重无漏。
    // 取证窗口＝preDel 快照之后：期间 pA/pC 删→还原（收敛为 upsert），pB 软删→硬 purge（收敛为 delete 墓碑）。
    const collected: { id: string; op: string }[] = [];
    let cc: string | null = preDel.syncCursor;
    let rounds = 0;
    while (cc && rounds++ < 60) {
      const r = await sync.changes(adminUser, spaceId, cc, undefined, "1");
      collected.push(...r.items.map((i) => ({ id: i.entityId, op: i.op })));
      cc = r.hasMore ? r.nextCursor : r.syncCursor;
      if (!r.hasMore) break;
    }
    const uniqKeys = new Set(collected.map((c) => `${c.id}:${c.op}`));
    const delB = collected.find((c) => c.id === pB && c.op === "delete");
    const upA = collected.find((c) => c.id === pA && c.op === "upsert");
    const upC = collected.find((c) => c.id === pC && c.op === "upsert");
    check("SY-17 changes-merge-paging-no-dup", uniqKeys.size === collected.length && !!delB && !!upA && !!upC,
      `items=${collected.length} uniq=${uniqKeys.size} delB=${!!delB} upA=${!!upA} upC=${!!upC} rounds=${rounds}`);

    // 全局 purge：retention.days 已在内存拉大 → candidates=0，只清到期墓碑。
    // 此刻唯一在期墓碑是 pB（pA/pC 已还原撤碑）。
    const freshPurge = await retention.purge();
    const tombBStill = await tombOf(pB);
    check("SY-23 purge-keeps-fresh-tombstone", freshPurge.candidates === 0 && freshPurge.deletedPages === 0 && !!tombBStill,
      `candidates=${freshPurge.candidates} deleted=${freshPurge.deletedPages} tombKept=${!!tombBStill}`);
    await prisma.$executeRaw`UPDATE page_tombstones SET purge_after = now() - interval '1 day' WHERE page_id = ${pB}::uuid`;
    const expiredPurge = await retention.purge();
    check("SY-24 purge-drops-expired-tombstone", expiredPurge.deletedPages === 0 && !(await tombOf(pB)),
      `deleted=${expiredPurge.deletedPages} tombGone=${!(await tombOf(pB))}`);

    // ---- ACL：行级过滤 / 409 / 404 ----
    // 例外用户：非成员，仅对 pA 授 viewer → 只见 pA（含其子页？子页无例外继承自 pA → 可见）
    await pages.setAcl(adminUser, pA, { userId: exc.id, level: "viewer" } as any);
    const excBoot = await sync.bootstrap(exc, { spaceId, limit: 100 });
    const excIds = excBoot.items.map((i) => i.entityId).sort();
    check("SY-25 row-level-acl-filter", excIds.length > 0 && excIds.every((id) => [pA, pC].includes(id)) && excIds.includes(pA),
      `excSees=${excIds.length} onlyGranted=${excIds.every((id) => [pA, pC].includes(id))}`);

    const outBoot = await call(() => sync.bootstrap(out, { spaceId, limit: 10 }));
    check("SY-26 no-access-404", !outBoot.ok && outBoot.status === 404, `status=${outBoot.ok ? 200 : outBoot.status}`);

    // 续页途中 ACL 变更 → 409（加成员即 bump acl_version）
    const mid = await sync.bootstrap(adminUser, { spaceId, limit: 1 });
    await spaces.addMember(spaceId, { userId: out.id, role: "viewer" } as any);
    const midNext = await call(() => sync.bootstrap(adminUser, { spaceId, limit: 1, cursor: mid.nextCursor! }));
    check("SY-27 mid-paging-acl-change-409", !midNext.ok && midNext.status === 409 && midNext.code === "ACL_CHANGED",
      `status=${midNext.ok ? 200 : midNext.status} code=${midNext.ok ? "" : midNext.code}`);
    const oldChanges = await call(() => sync.changes(adminUser, spaceId, b1.syncCursor, undefined, "10"));
    check("SY-28 changes-acl-change-409", !oldChanges.ok && oldChanges.status === 409 && oldChanges.code === "ACL_CHANGED",
      `status=${oldChanges.ok ? 200 : oldChanges.status} code=${oldChanges.ok ? "" : oldChanges.code}`);
    await spaces.removeMember(spaceId, out.id);

    // 归档联动 aclVersion（评审#19）
    const preArchive = await sync.bootstrap(adminUser, { spaceId, limit: 1 });
    await spaces.update(spaceId, { status: "archived" } as any);
    const archivedNext = await call(() => sync.bootstrap(adminUser, { spaceId, limit: 1, cursor: preArchive.nextCursor ?? preArchive.syncCursor }));
    check("SY-29 archive-bumps-aclversion", !archivedNext.ok && archivedNext.status === 409 && archivedNext.code === "ACL_CHANGED",
      `status=${archivedNext.ok ? 200 : archivedNext.status} code=${archivedNext.ok ? "" : archivedNext.code}`);
    await spaces.update(spaceId, { status: "active" } as any);

    // ---- 游标安全：过期 / 篡改 / 跨用户 / 跨空间 ----
    const fresh = await sync.bootstrap(adminUser, { spaceId, limit: 100 });
    const SECRET = hkdfSha256(env.session.secret, "kh-cursor-v1");
    const forge = (payload: any) => {
      const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
      return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
    };
    const decodeBody = (t: string) => JSON.parse(Buffer.from(t.slice(0, t.lastIndexOf(".")), "base64url").toString("utf8"));
    const good = decodeBody(fresh.syncCursor);
    const stale = forge({ ...good, t: Date.now() - 31 * DAY });
    const staleRes = await call(() => sync.changes(adminUser, spaceId, stale, undefined, "10"));
    check("SY-30 cursor-30d-expired-410", !staleRes.ok && staleRes.status === 410 && staleRes.code === "CURSOR_EXPIRED",
      `status=${staleRes.ok ? 200 : staleRes.status} code=${staleRes.ok ? "" : staleRes.code}`);
    const tampered = `${fresh.syncCursor.slice(0, fresh.syncCursor.lastIndexOf("."))}.AAAA`;
    const tamperRes = await call(() => sync.changes(adminUser, spaceId, tampered, undefined, "10"));
    check("SY-31 tampered-cursor-400", !tamperRes.ok && tamperRes.status === 400, `status=${tamperRes.ok ? 200 : tamperRes.status}`);
    const crossUser = await call(() => sync.changes(member, spaceId, fresh.syncCursor, undefined, "10"));
    check("SY-32 cross-user-cursor-400", !crossUser.ok && crossUser.status === 400, `status=${crossUser.ok ? 200 : crossUser.status}`);
    const otherSpace = uuidv7();
    await prisma.space.create({ data: { id: otherSpace, name: "M2 Sync 他空间", slug: `m2-sync-other-${otherSpace}`, ownerId: admin.id } });
    const crossSpace = await call(() => sync.changes(adminUser, otherSpace, fresh.syncCursor, undefined, "10"));
    check("SY-33 cross-space-cursor-400", !crossSpace.ok && crossSpace.status === 400, `status=${crossSpace.ok ? 200 : crossSpace.status}`);
    const noCursor = await call(() => sync.changes(adminUser, spaceId, undefined, undefined, "10"));
    check("SY-34 missing-cursor-400", !noCursor.ok && noCursor.status === 400, `status=${noCursor.ok ? 200 : noCursor.status}`);
    const badSince = await call(() => sync.changes(adminUser, spaceId, fresh.syncCursor, "not-a-date", "10"));
    check("SY-35 bad-updatedSince-400", !badSince.ok && badSince.status === 400, `status=${badSince.ok ? 200 : badSince.status}`);
    const okSince = await call(() => sync.changes(adminUser, spaceId, fresh.syncCursor, new Date(Date.now() - DAY).toISOString(), "10"));
    check("SY-36 updatedSince-auxiliary-no-loss", okSince.ok === true, `ok=${okSince.ok}`);

    // seq 空间内单调：连续写路后 space.sync_seq 严格递增
    const s0 = await spaceSeq();
    await newNote("单调验证");
    const s1 = await spaceSeq();
    await newNote("单调验证二");
    const s2 = await spaceSeq();
    check("SY-37 space-seq-monotonic", s1 > s0 && s2 > s1, `${s0}→${s1}→${s2}`);

    // ---- HTTP 契约：独立 API(4015，fs 驱动) 子进程 ----
    const mkBearer = async (userId: string) => {
      const token = newToken();
      const id = uuidv7();
      await prisma.deviceSession.create({ data: { id, userId, familyId: uuidv7(), platform: "android", accessTokenHash: hashToken(token), accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + DAY) } });
      deviceIds.push(id);
      return token;
    };
    const tAdmin = await mkBearer(admin.id);
    const tOut = await mkBearer(out.id);
    const childEnv = { ...process.env, PORT: String(API_PORT), REDIS_URL, DATABASE_URL: DB, KH_HOST_IP: HOST_IP, STORAGE_DRIVER: "fs", STORAGE_FS_ROOT: storageDir };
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
    let hb: any = null, hbStatus = 0, hcStatus = 0, hc: any = null, hOut = 0, hCfg: any = null, hBad = 0;
    if (up) {
      hCfg = await (await fetch(`${HBASE}/client/config`)).json();
      const r = await fetch(`${HBASE}/sync/bootstrap`, { method: "POST", headers: ah(tAdmin), body: JSON.stringify({ spaceId, limit: 2 }) });
      hbStatus = r.status; hb = await r.json();
      if (hb?.syncCursor) {
        const cr = await fetch(`${HBASE}/sync/changes?spaceId=${spaceId}&cursor=${encodeURIComponent(hb.syncCursor)}&limit=5`, { headers: ah(tAdmin) });
        hcStatus = cr.status; hc = await cr.json();
      }
      hOut = (await fetch(`${HBASE}/sync/bootstrap`, { method: "POST", headers: ah(tOut), body: JSON.stringify({ spaceId }) })).status;
      hBad = (await fetch(`${HBASE}/sync/bootstrap`, { method: "POST", headers: ah(tAdmin), body: JSON.stringify({ spaceId, evil: 1 }) })).status;
    }
    check("HTTP-01 bootstrap-200-envelope", up && hbStatus === 200 && Array.isArray(hb?.items) && typeof hb?.snapshotSeq === "string" && !!hb?.syncCursor,
      `up=${up} status=${hbStatus} snapshotSeq=${hb?.snapshotSeq}`);
    check("HTTP-02 changes-200-envelope", up && hcStatus === 200 && Array.isArray(hc?.items) && "hasMore" in (hc ?? {}),
      `status=${hcStatus} items=${hc?.items?.length}`);
    check("HTTP-03 no-access-404", up && hOut === 404, `out=${hOut}`);
    check("HTTP-04 dto-whitelist-400", up && hBad === 400, `badBody=${hBad}`);
    check("HTTP-05 offlineCache-capability-true", up && hCfg?.capabilities?.offlineCache === true, `offlineCache=${hCfg?.capabilities?.offlineCache}`);
  } finally {
    if (child) { child.kill("SIGTERM"); await sleep(1500); if (child.exitCode === null) child.kill("SIGKILL"); }
    fs.rmSync(childLog, { force: true });
    settings.crawlWhitelist = realWhitelist;
    settings.get = realGet;
    docker("rm", "-f", redisContainer);
    // DB 清理：墓碑 → 页（级联 pageObject/chunks/job）→ 对象 → 空间 → 夹具用户。
    await prisma.pageTombstone.deleteMany({ where: { spaceId } }).catch(() => {});
    const pageIds = [...createdPages];
    if (pageIds.length) {
      await prisma.ingestionJob.deleteMany({ where: { pageId: { in: pageIds } } }).catch(() => {});
      await prisma.pageObject.deleteMany({ where: { pageId: { in: pageIds } } }).catch(() => {});
      await prisma.$executeRaw`DELETE FROM pages WHERE space_id = ${spaceId}::uuid AND parent_id IS NOT NULL`.catch(() => {});
      await prisma.$executeRaw`DELETE FROM pages WHERE space_id = ${spaceId}::uuid`.catch(() => {});
    }
    await prisma.object.deleteMany({ where: { id: { in: [...createdObjects] } } }).catch(() => {});
    await prisma.deviceSession.deleteMany({ where: { id: { in: deviceIds } } }).catch(() => {});
    await prisma.space.deleteMany({ where: { slug: { startsWith: "m2-sync-" } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { email: { startsWith: "probe-sync-" } } }).catch(() => {});
    fs.rmSync(storageDir, { recursive: true, force: true });
    await app.close();
    await prisma.$disconnect();
  }

  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });