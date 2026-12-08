/**
 * M2-A A.6 推送设备登记探针（契约 04 §5.12）。
 * 运行（WSL）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-push.ts
 * 前置：apps/api/dist 已编译；docker 可用（独立 Redis 6393）。
 *
 * 架构：全部走 HTTP（独立 API 4016，fs 驱动，独立 Redis），因为登记/注销/撤销联动/改密/停用
 * 都是既有控制器路径；DB 断言与唯一约束/FK 级联用 PrismaClient 直连。
 * 夹具：2 个普通用户（已知口令，真设备登录）+ 现网管理员（只铸 Bearer 会话，不改其口令）；
 * 设置开关 push.enabled 结束后恢复原值；结束全清理（登记/会话/用户/容器/存储目录/日志）。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const DB = process.env.DATABASE_URL ?? "postgresql://kh:change_me_pg@localhost:5432/kh";
const HOST_IP = process.env.KH_HOST_IP ?? "172.29.64.1";
const REDIS_PORT = 6393;
const API_PORT = 4016;
const DAY = 86400_000;

let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const newToken = () => randomBytes(32).toString("hex");

async function main() {
  const redisContainer = "kh-probe-push-redis";
  docker("rm", "-f", redisContainer);
  const started = docker("run", "-d", "--name", redisContainer, "-p", `${REDIS_PORT}:6379`, "redis:7.2-alpine");
  if (started.status !== 0) throw new Error(`独立 Redis 启动失败：${started.stderr}`);
  const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`;
  const storageDir = path.join(ROOT, "apps/api/probe_push_objects");
  fs.mkdirSync(storageDir, { recursive: true });
  Object.assign(process.env, {
    NODE_ENV: "development", DATABASE_URL: DB, KH_HOST_IP: HOST_IP, REDIS_URL,
    STORAGE_DRIVER: "fs", STORAGE_FS_ROOT: storageDir, KH_OCR: "0", KH_ASR: "0",
  });

  const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
  const { PrismaClient } = apiRequire("@prisma/client");
  const argon2: any = apiRequire("argon2");
  const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };
  const prisma = new PrismaClient({ datasources: { db: { url: DB } } });

  const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@kh.local" } });
  const PW = "ProbePush!2026";
  const mkUser = async (label: string) => {
    const id = uuidv7();
    await prisma.user.create({
      data: { id, email: `probe-push-${label}-${id}@kh.local`, name: `Push ${label}`, passwordHash: await argon2.hash(PW), status: "active", kind: "member" },
    });
    return id;
  };
  const u1 = await mkUser("main");
  const u2 = await mkUser("other");
  const fixtureUsers = [u1, u2];

  // 管理员 Bearer（不改现网管理员口令/会话，只新增一条夹具会话，结束删除）。
  const adminToken = newToken();
  const adminSessionId = uuidv7();
  await prisma.deviceSession.create({
    data: {
      id: adminSessionId, userId: admin.id, familyId: uuidv7(), platform: "android",
      accessTokenHash: sha256(adminToken), accessExpiresAt: new Date(Date.now() + 3_600_000),
      refreshExpiresAt: new Date(Date.now() + DAY),
    },
  });

  const childLog = path.join(ROOT, "apps/api/probe_push_4016.log");
  const childFd = fs.openSync(childLog, "w");
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: path.join(ROOT, "apps/api"),
    env: { ...process.env, PORT: String(API_PORT), REDIS_URL, DATABASE_URL: DB, KH_HOST_IP: HOST_IP, STORAGE_DRIVER: "fs", STORAGE_FS_ROOT: storageDir },
    stdio: ["ignore", childFd, childFd],
  });

  const BASE = `http://127.0.0.1:${API_PORT}/api/v1`;
  const H = (t?: string) => ({ "content-type": "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}) });
  const req = async (method: string, p: string, token?: string, body?: unknown) => {
    const r = await fetch(`${BASE}${p}`, { method, headers: H(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let json: any = null;
    try { json = await r.json(); } catch { /* 204 无体 */ }
    return { status: r.status, body: json };
  };
  const rowsOf = (userId: string) => prisma.pushDevice.findMany({ where: { userId } });
  const T = (n: number) => `probe-push-token-${n}-${randomBytes(24).toString("hex")}`;

  let up = false;
  let originalPush: boolean | null = null;
  let pushRowExisted = false;
  let u1Password = PW;
  const sessions: string[] = [adminSessionId];
  try {
    for (let i = 0; i < 75; i++) {
      await sleep(2000);
      if (child.exitCode !== null) break;
      try { const h = await fetch(`http://127.0.0.1:${API_PORT}/health`, { signal: AbortSignal.timeout(1500) }); if (h.status === 200) { up = true; break; } } catch { /* 未就绪 */ }
    }
    if (!up) throw new Error(`独立 API 未就绪，日志：\n${fs.readFileSync(childLog, "utf8").slice(-4000)}`);

    const login = async (userId: string, password: string) => {
      // 登录限流 5/分/IP：本探针需多次真登录，清掉「独立 Redis」里的限流键（不触碰现网 Redis）。
      docker("exec", redisContainer, "redis-cli", "FLUSHDB");
      const email = (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })).email;
      const r = await req("POST", "/auth/device/login", undefined, { email, password, platform: "android", deviceName: "probe-push" });
      if (r.status !== 200) throw new Error(`设备登录失败 ${r.status} ${JSON.stringify(r.body)}`);
      sessions.push(r.body.deviceId);
      return { access: r.body.accessToken as string, refresh: r.body.refreshToken as string, session: r.body.deviceId as string };
    };
    const s1 = await login(u1, u1Password);
    const s2 = await login(u2, PW);

    // ---- 默认关：注册 503，能力位 false ----
    const t1 = T(1);
    const off = await req("POST", "/notifications/push/devices", s1.access, { token: t1, platform: "android", deviceId: "dev-1" });
    check("PU-01 disabled-503", off.status === 503 && off.body?.error?.code === "PUSH_UNAVAILABLE", `status=${off.status} code=${off.body?.error?.code}`);
    const cfgOff = await req("GET", "/client/config");
    check("PU-02 config-push-false", cfgOff.body?.capabilities?.push === false, `push=${cfgOff.body?.capabilities?.push}`);
    check("PU-03 disabled-no-row", (await rowsOf(u1)).length === 0, `rows=${(await rowsOf(u1)).length}`);

    // ---- 管理员开启（走既有 admin/settings PATCH，新 DTO 分支）----
    const before = await req("GET", "/admin/settings", adminToken);
    originalPush = before.body?.push?.enabled ?? false;
    pushRowExisted = !!(await prisma.systemSetting.findUnique({ where: { key: "push.enabled" }, select: { key: true } }));
    const on = await req("PATCH", "/admin/settings", adminToken, { push: { enabled: true } });
    const cfgOn = await req("GET", "/client/config");
    check("PU-04 enable-via-admin-settings", on.status === 200 && on.body?.push?.enabled === true && cfgOn.body?.capabilities?.push === true,
      `patch=${on.status} setting=${on.body?.push?.enabled} config=${cfgOn.body?.capabilities?.push}`);

    // ---- 登记：哈希/密文/会话关联 ----
    const reg1 = await req("POST", "/notifications/push/devices", s1.access, { token: t1, platform: "android", deviceId: "dev-1" });
    const rows1 = await rowsOf(u1);
    const r1 = rows1[0];
    check("PU-05 register-stores-hash-and-ciphertext",
      reg1.status === 200 && reg1.body?.deviceId === "dev-1" && rows1.length === 1 && !!r1 &&
      r1.tokenHash !== t1 && /^[0-9a-f]{64}$/.test(r1.tokenHash) && !r1.tokenEncrypted.includes(t1) && r1.deviceSessionId === s1.session,
      `status=${reg1.status} rows=${rows1.length} hash64=${/^[0-9a-f]{64}$/.test(r1?.tokenHash ?? "")} plainAbsent=${!r1?.tokenEncrypted.includes(t1)} sessionLinked=${r1?.deviceSessionId === s1.session}`);

    // ---- 同 token 幂等（密文每次不同）----
    await sleep(5);
    const reg2 = await req("POST", "/notifications/push/devices", s1.access, { token: t1, platform: "android", deviceId: "dev-1" });
    const rows2 = await rowsOf(u1);
    check("PU-06 same-token-idempotent",
      reg2.status === 200 && rows2.length === 1 && rows2[0]!.id === r1!.id &&
      rows2[0]!.tokenEncrypted !== r1!.tokenEncrypted && rows2[0]!.lastSeenAt.getTime() >= r1!.lastSeenAt.getTime(),
      `rows=${rows2.length} sameId=${rows2[0]?.id === r1?.id} cipherChanged=${rows2[0]?.tokenEncrypted !== r1?.tokenEncrypted}`);

    // ---- 同设备换 token（FCM 轮换）----
    const t2 = T(2);
    await req("POST", "/notifications/push/devices", s1.access, { token: t2, platform: "android", deviceId: "dev-1" });
    const rows3 = await rowsOf(u1);
    check("PU-07 same-device-token-rotation", rows3.length === 1 && rows3[0]!.tokenHash !== r1!.tokenHash && rows3[0]!.deviceId === "dev-1",
      `rows=${rows3.length} hashChanged=${rows3[0]?.tokenHash !== r1?.tokenHash}`);

    // ---- 同 token 换设备标识：仍一行（token 唯一）----
    await req("POST", "/notifications/push/devices", s1.access, { token: t2, platform: "android", deviceId: "dev-2" });
    const rows4 = await rowsOf(u1);
    check("PU-08 same-token-new-deviceid", rows4.length === 1 && rows4[0]!.deviceId === "dev-2",
      `rows=${rows4.length} deviceId=${rows4[0]?.deviceId}`);

    // ---- DB 唯一约束（绕过服务直插）----
    const dupDevice = await prisma.$executeRaw`
      INSERT INTO push_devices (id, user_id, device_id, platform, token_hash, token_encrypted)
      VALUES (${uuidv7()}::uuid, ${u1}::uuid, 'dev-2', 'android', ${sha256("other-token")}, 'v1:x')
    `.then(() => "inserted").catch((e: any) => String(e?.meta?.code ?? e?.message ?? e));
    check("PU-09 unique-user-device", dupDevice.includes("23505") || dupDevice.includes("Unique"), `result=${dupDevice}`);
    const dupToken = await prisma.$executeRaw`
      INSERT INTO push_devices (id, user_id, device_id, platform, token_hash, token_encrypted)
      VALUES (${uuidv7()}::uuid, ${u1}::uuid, 'dev-9', 'android', ${rows4[0]!.tokenHash}, 'v1:x')
    `.then(() => "inserted").catch((e: any) => String(e?.meta?.code ?? e?.message ?? e));
    check("PU-10 unique-user-token", dupToken.includes("23505") || dupToken.includes("Unique"), `result=${dupToken}`);

    // ---- 跨用户：同 token 各自独立；删他人设备 403 ----
    const regOther = await req("POST", "/notifications/push/devices", s2.access, { token: t2, platform: "android", deviceId: "dev-3" });
    check("PU-11 cross-user-same-token-isolated",
      regOther.status === 200 && (await rowsOf(u1)).length === 1 && (await rowsOf(u2)).length === 1,
      `status=${regOther.status} u1=${(await rowsOf(u1)).length} u2=${(await rowsOf(u2)).length}`);
    const crossDel = await req("DELETE", "/notifications/push/devices/dev-3", s1.access);
    check("PU-12 cross-user-delete-403", crossDel.status === 403 && crossDel.body?.error?.code === "FORBIDDEN" && (await rowsOf(u2)).length === 1,
      `status=${crossDel.status} code=${crossDel.body?.error?.code} u2Rows=${(await rowsOf(u2)).length}`);

    // ---- 注销：204 + 幂等 404 ----
    const del1 = await req("DELETE", "/notifications/push/devices/dev-2", s1.access);
    const del2 = await req("DELETE", "/notifications/push/devices/dev-2", s1.access);
    check("PU-13 unregister-204-then-404", del1.status === 204 && del2.status === 404 && (await rowsOf(u1)).length === 0,
      `first=${del1.status} second=${del2.status} rows=${(await rowsOf(u1)).length}`);

    // ---- DTO / 鉴权 ----
    const badPlatform = await req("POST", "/notifications/push/devices", s1.access, { token: T(3), platform: "ios", deviceId: "dev-x" });
    const badExtra = await req("POST", "/notifications/push/devices", s1.access, { token: T(3), platform: "android", deviceId: "dev-x", evil: 1 });
    const badToken = await req("POST", "/notifications/push/devices", s1.access, { token: "short", platform: "android", deviceId: "dev-x" });
    check("PU-14 dto-validation-400", badPlatform.status === 400 && badExtra.status === 400 && badToken.status === 400,
      `platform=${badPlatform.status} extra=${badExtra.status} shortToken=${badToken.status}`);
    const noAuth = await req("POST", "/notifications/push/devices", undefined, { token: T(3), platform: "android", deviceId: "dev-x" });
    check("PU-15 unauthenticated-401", noAuth.status === 401, `status=${noAuth.status}`);

    // ---- 撤销联动：单设备撤销 ----
    await req("POST", "/notifications/push/devices", s1.access, { token: T(4), platform: "android", deviceId: "dev-4" });
    const revokeOne = await req("DELETE", `/auth/devices/${s1.session}`, s1.access);
    const afterRevoke = await prisma.pushDevice.count({ where: { deviceSessionId: s1.session } });
    check("PU-16 device-revoke-cleans-push", revokeOne.status === 204 && afterRevoke === 0, `status=${revokeOne.status} rows=${afterRevoke}`);

    // ---- 撤销联动：登出 ----
    const s1b = await login(u1, u1Password);
    await req("POST", "/notifications/push/devices", s1b.access, { token: T(5), platform: "android", deviceId: "dev-5" });
    const logout = await req("POST", "/auth/device/logout", undefined, { refreshToken: s1b.refresh });
    const afterLogout = await prisma.pushDevice.count({ where: { deviceSessionId: s1b.session } });
    check("PU-17 logout-cleans-push", logout.status === 204 && afterLogout === 0, `status=${logout.status} rows=${afterLogout}`);

    // ---- 撤销联动：全设备登出 ----
    const s1c = await login(u1, u1Password);
    await req("POST", "/notifications/push/devices", s1c.access, { token: T(6), platform: "android", deviceId: "dev-6" });
    const revokeAll = await req("DELETE", "/auth/devices", s1c.access);
    check("PU-18 revoke-all-cleans-push", revokeAll.status === 204 && (await rowsOf(u1)).length === 0,
      `status=${revokeAll.status} rows=${(await rowsOf(u1)).length}`);

    // ---- 撤销联动：改密 ----
    const s1d = await login(u1, u1Password);
    await req("POST", "/notifications/push/devices", s1d.access, { token: T(7), platform: "android", deviceId: "dev-7" });
    const newPassword = `${PW}x`;
    const chpw = await req("POST", "/auth/password", s1d.access, { currentPassword: u1Password, newPassword });
    if (chpw.status === 204) u1Password = newPassword;
    check("PU-19 password-change-cleans-push", chpw.status === 204 && (await rowsOf(u1)).length === 0,
      `status=${chpw.status} rows=${(await rowsOf(u1)).length}`);

    // ---- 撤销联动：管理员停用 ----
    const disable = await req("PATCH", `/admin/users/${u2}`, adminToken, { status: "disabled" });
    check("PU-20 admin-disable-cleans-push", disable.status === 200 && (await rowsOf(u2)).length === 0,
      `status=${disable.status} rows=${(await rowsOf(u2)).length}`);

    // ---- FK 级联：硬删设备会话 ----
    const s1e = await login(u1, u1Password);
    await req("POST", "/notifications/push/devices", s1e.access, { token: T(8), platform: "android", deviceId: "dev-8" });
    await prisma.deviceRefreshToken.deleteMany({ where: { sessionId: s1e.session } });
    await prisma.deviceSession.delete({ where: { id: s1e.session } });
    const afterCascade = await prisma.pushDevice.count({ where: { deviceSessionId: s1e.session } });
    check("PU-21 session-hard-delete-cascades", afterCascade === 0, `rows=${afterCascade}`);

    // ---- 关闭开关：注册再次 503，注销仍可用（清理不受开关影响）----
    const s1f = await login(u1, u1Password);
    await req("POST", "/notifications/push/devices", s1f.access, { token: T(9), platform: "android", deviceId: "dev-10" });
    const offAgain = await req("PATCH", "/admin/settings", adminToken, { push: { enabled: false } });
    const regOff = await req("POST", "/notifications/push/devices", s1f.access, { token: T(10), platform: "android", deviceId: "dev-11" });
    const delOff = await req("DELETE", "/notifications/push/devices/dev-10", s1f.access);
    const cfgFinal = await req("GET", "/client/config");
    check("PU-22 disable-again-503-delete-still-works",
      offAgain.status === 200 && regOff.status === 503 && regOff.body?.error?.code === "PUSH_UNAVAILABLE" && delOff.status === 204 && cfgFinal.body?.capabilities?.push === false,
      `patch=${offAgain.status} register=${regOff.status}/${regOff.body?.error?.code} delete=${delOff.status} config=${cfgFinal.body?.capabilities?.push}`);

    // ---- token 明文不落日志 ----
    fs.closeSync(childFd);
    const log = fs.readFileSync(childLog, "utf8");
    const leaked = [t1, t2].some((t) => log.includes(t));
    check("PU-23 token-not-logged", !leaked, `logBytes=${log.length} leaked=${leaked}`);
  } finally {
    if (child.exitCode === null) { child.kill("SIGTERM"); await sleep(1500); if (child.exitCode === null) child.kill("SIGKILL"); }
    try { fs.closeSync(childFd); } catch { /* 已关 */ }
    // 设置恢复原值（原本无行则删行，保持现网 system_settings 不被探针改写）。
    if (originalPush !== null) {
      if (pushRowExisted) {
        await prisma.systemSetting.updateMany({ where: { key: "push.enabled" }, data: { value: originalPush } }).catch(() => {});
      } else {
        await prisma.systemSetting.deleteMany({ where: { key: "push.enabled" } }).catch(() => {});
      }
    }
    await prisma.pushDevice.deleteMany({ where: { userId: { in: fixtureUsers } } }).catch(() => {});
    await prisma.deviceRefreshToken.deleteMany({ where: { sessionId: { in: sessions } } }).catch(() => {});
    await prisma.deviceSession.deleteMany({ where: { userId: { in: [...fixtureUsers, admin.id] }, id: { in: sessions } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: fixtureUsers } } }).catch(() => {});
    fs.rmSync(childLog, { force: true });
    fs.rmSync(storageDir, { recursive: true, force: true });
    docker("rm", "-f", redisContainer);
    await prisma.$disconnect();
  }

  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
}

void main();