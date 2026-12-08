/**
 * M2-A A.3 SSE 弱网续传 + 显式取消探针。
 * 运行（WSL，API 已起）：apps/api 下
 *   DATABASE_URL=postgresql://kh:change_me_pg@localhost:5432/kh KH_HOST_IP=172.29.64.1 \
 *   ./node_modules/.bin/tsx ../../tools/probe-m2-sse.ts
 * 夹具：1 空间 + 1 note 页 + 3 chunks（page-ask 直读 chunks，不依赖向量索引）；
 * bearer/cookie 会话直建 DB（绕登录限流）；第二用户；结束全清理。
 * SE-11 另起独立 Redis(6390)+API(4012)，生成中途 kill 独立 Redis 验证运行中故障降级，跑完即清理（不触碰共享 kh-redis）。
 */
import "reflect-metadata";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { hashToken, newToken } from "../apps/api/src/common/session";

const ROOT = path.resolve(__dirname, "..");
const apiRequire = createRequire(path.join(ROOT, "apps/api/package.json"));
const argon2: any = apiRequire("argon2");
const { uuidv7 } = apiRequire("@kh/shared") as { uuidv7: () => string };
const BASE = "http://127.0.0.1:4000/api/v1";
const prisma = new PrismaService();
let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}

function redisCli(...args: string[]) {
  return spawnSync("docker", ["exec", "kh-redis", "redis-cli", "-n", "0", ...args], { encoding: "utf8" }).stdout?.trim() ?? "";
}
const clearAiRate = (userId: string) => redisCli("DEL", `kh:rate:ai:${userId}`);

interface SseEv { id?: string; event: string; data: any }
async function* sseEvents(res: Response): AsyncGenerator<SseEv> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (block.startsWith(":")) continue;
        let id: string | undefined, event = "message", data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        yield { id, event, data: JSON.parse(data) };
      }
    }
  } catch { /* abort：断连即停 */ } finally {
    reader.releaseLock();
  }
}

type Auth = { bearer: string } | { cookie: string; csrf: string };
function authHeaders(a: Auth, lastEventId?: string): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if ("bearer" in a) h.authorization = `Bearer ${a.bearer}`;
  else { h.cookie = `kh_session=${a.cookie}; kh_csrf=${a.csrf}`; h["x-csrf-token"] = a.csrf; }
  if (lastEventId) h["last-event-id"] = lastEventId;
  return h;
}
async function postSse(base: string, p: string, body: unknown, a: Auth, signal?: AbortSignal, lastEventId?: string) {
  return fetch(`${base}${p}`, { method: "POST", headers: authHeaders(a, lastEventId), body: JSON.stringify(body), signal });
}
async function collect(res: Response, stop?: (ev: SseEv, all: SseEv[]) => boolean): Promise<SseEv[]> {
  const out: SseEv[] = [];
  for await (const ev of sseEvents(res)) {
    out.push(ev);
    if (stop?.(ev, out)) break;
  }
  return out;
}
const deltaText = (evs: SseEv[]) => evs.filter((e) => e.event === "delta").map((e) => e.data.text).join("");
const hasEvent = (evs: SseEv[], name: string) => evs.some((e) => e.event === name);

async function waitPersist(assistantId: string, ms = 120_000): Promise<any> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const row = await prisma.chatMessage.findUnique({ where: { id: assistantId } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`assistant ${assistantId} 未在 ${ms}ms 内落库`);
}

/** 慢速 mock OpenAI 流：40 delta×25ms（≈1s），首 delta 带 [c1] 引用避免重试；客户端 abort 即停。
 *  本地模型服务停机时给 SE-01/06/07 一个可中断的多 delta 流（不依赖真实模型/显存）。 */
function startMockModel(port: number): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && (req.url || "").includes("/chat/completions")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let closed = false;
      req.on("close", () => { closed = true; });
      void (async () => {
        for (let i = 0; i < 40; i++) {
          if (closed || res.writableEnded) return;
          const piece = `${i === 0 ? "紫贝备份注意事项[c1]：" : ""}第${i + 1}条：备份窗口避开高峰，校验和异机留存。`;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
          await new Promise((r) => setTimeout(r, 25));
        }
        if (!closed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 200 } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      })();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-stream" }] }));
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

(async () => {
  setTimeout(() => { console.error("[WATCHDOG] 280s 仍未结束，强制退出"); process.exit(3); }, 280_000).unref();
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@kh.local" } });
  const LONG_Q = "请逐条完整列出资料附录中的全部 40 条注意事项，从第 1 条到第 40 条一条都不要省略，不要总结、不要合并，每条都原样展开。";

  // ---- 夹具 ----
  const spaceId = uuidv7();
  await prisma.space.create({ data: { id: spaceId, name: "probe-m2-sse", slug: `probe-m2-sse-${spaceId}`, ownerId: admin.id } });
  const pageId = uuidv7();
  await prisma.page.create({ data: { id: pageId, spaceId, parentId: null, type: "note", title: "备份手册（探针）", position: 0, createdBy: admin.id, updatedBy: admin.id } });
  const chunkTexts = [
    "紫贝备份第一步：每日凌晨执行 pg_dump -Fc kh 生成自定义格式_dump，保留 7 天。",
    "紫贝备份第二步：对象存储目录 var/objects 用 rsync 增量同步到异机，校验 sha256。",
    "紫贝备份第三步：每月做一次恢复演练，在隔离库 pg_restore 并核对页数与引用完整性。",
    // 长块：迫使模型逐段复述时产出足够多 delta，断连/取消才能落在生成中段（短答案单 delta 会破坏续传断言）。
    "紫贝备份附录（逐条展开）：" + Array.from({ length: 40 }, (_, i) => `第${i + 1}条注意事项：备份窗口避开业务高峰，校验和必须异机留存，恢复演练要记录耗时与失败点，密钥与口令不入备份明文，归档按周轮转并保留审计日志。`).join(""),
  ];
  await prisma.chunk.createMany({ data: chunkTexts.map((t, i) => ({ id: uuidv7(), pageId, ordinal: i, indexVersion: 1, text: t, tokenCount: Math.ceil(t.length / 2) })) });

  const mkBearer = async (userId: string) => {
    const token = newToken();
    const id = uuidv7();
    await prisma.deviceSession.create({ data: { id, userId, familyId: uuidv7(), platform: "android", accessTokenHash: hashToken(token), accessExpiresAt: new Date(Date.now() + 3_600_000), refreshExpiresAt: new Date(Date.now() + 86_400_000) } });
    return { auth: { bearer: token } as Auth, deviceId: id };
  };
  const b1 = await mkBearer(admin.id);
  const user2Id = uuidv7();
  await prisma.user.create({ data: { id: user2Id, email: `probe-sse-${user2Id}@kh.local`, name: "ProbeSse2", passwordHash: await argon2.hash("ProbeSse!2026") } });
  const b2 = await mkBearer(user2Id);
  const cookieToken = newToken();
  const cookieSessionId = uuidv7();
  await prisma.session.create({ data: { id: cookieSessionId, userId: admin.id, tokenHash: hashToken(cookieToken), expiresAt: new Date(Date.now() + 3_600_000) } });
  const cookieAuth: Auth = { cookie: cookieToken, csrf: newToken() };

  const sessionIds = new Set<string>();
  const streamIds = new Set<string>();
  const deviceIds = [b1.deviceId, b2.deviceId];
  let child: ReturnType<typeof spawn> | null = null;
  let redisContainer = "";
  let mockServer: http.Server | null = null;
  const mockProviderId = uuidv7();
  let origRoute: { providerId: string; model: string } | null = null;

  try {
    // 临时把 global chat 路由指向探针 mock（本地模型停机时保证可中断多 delta 流），finally 精确还原。
    mockServer = await startMockModel(8090);
    origRoute = await prisma.modelRoute.findFirst({ where: { scopeType: "global", scopeId: "", purpose: "chat" }, select: { providerId: true, model: true } });
    await prisma.modelProvider.deleteMany({ where: { name: "probe-mock-sse" } });
    await prisma.modelProvider.create({ data: { id: mockProviderId, name: "probe-mock-sse", kind: "chat", baseUrl: "http://127.0.0.1:8090/v1", models: ["mock-stream"], enabled: true } });
    if (origRoute) await prisma.modelRoute.update({ where: { scopeType_scopeId_purpose: { scopeType: "global", scopeId: "", purpose: "chat" } }, data: { providerId: mockProviderId, model: "mock-stream" } });

    // SE-01 bearer 断线重连：补发无重复 delta，拼接=落库正文；SE-08 meta 不重发；SE-09 meta 含 streamId
    clearAiRate(admin.id);
    const crid1 = uuidv7();
    const body1 = { pageId, message: LONG_Q, clientRequestId: crid1 };
    const ctrl1 = new AbortController();
    const res1 = await postSse(BASE, "/ai/page-ask", body1, b1.auth, ctrl1.signal);
    const part1 = await collect(res1, (ev) => ev.event === "delta");
    ctrl1.abort();
    const meta1 = part1.find((e) => e.event === "meta")!;
    const assistantId1 = meta1.data.messageId;
    const streamId1 = meta1.data.streamId;
    sessionIds.add(meta1.data.sessionId); streamIds.add(streamId1);
    const lastId1 = part1[part1.length - 1]!.id!;
    // 先重连再等落库：mock 流仅 ~1s，先 waitPersist 会让生成先结束，重连落到 410（假报警）。
    const res1b = await postSse(BASE, "/ai/page-ask", body1, b1.auth, undefined, lastId1);
    const part2 = await collect(res1b);
    const row1 = await waitPersist(assistantId1);
    const ids2 = part2.map((e) => e.id!);
    const monotonic = ids2.every((id, i) => id > lastId1 && (i === 0 || id > ids2[i - 1]!));
    const userRows1 = await prisma.chatMessage.count({ where: { clientRequestId: crid1, role: "user" } });
    const userRow1 = await prisma.chatMessage.findFirstOrThrow({ where: { clientRequestId: crid1, role: "user" } });
    check("SE-01 reconnect-no-dup", res1.status === 200 && part1.some((e) => e.event === "delta") && hasEvent(part2, "done") && monotonic && deltaText(part1) + deltaText(part2) === row1.content && userRows1 === 1, `p1=${part1.length} p2=${part2.length} res1b=${res1b.status} mono=${monotonic} sum=${deltaText(part1).length + deltaText(part2).length}ch db=${row1.content.length}ch`);
    check("SE-08 meta-no-recount", !hasEvent(part2, "meta"), `p2events=${part2.map((e) => e.event).join(",")}`);
    check("SE-09 meta-streamId", typeof streamId1 === "string" && userRow1.streamId === streamId1 && userRow1.assistantId === assistantId1, `streamId=${streamId1}`);

    // SE-02 chat 无 sessionId 同键重试：仅 1 用户消息 + 1 session（绑定查找先于建会话）
    clearAiRate(admin.id);
    const crid2 = uuidv7();
    const body2 = { message: "紫贝备份的步骤是什么？", spaceIds: [spaceId], clientRequestId: crid2 };
    const res2 = await postSse(BASE, "/ai/chat", body2, b1.auth);
    const evs2 = await collect(res2);
    const meta2 = evs2.find((e) => e.event === "meta")!;
    sessionIds.add(meta2.data.sessionId); streamIds.add(meta2.data.streamId);
    const res2b = await postSse(BASE, "/ai/chat", body2, b1.auth);
    const evs2b = await collect(res2b);
    const sessCount = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(DISTINCT session_id)::bigint AS n FROM chat_messages WHERE client_request_id = ${crid2}::uuid AND role = 'user'`;
    const userRows2 = await prisma.chatMessage.count({ where: { clientRequestId: crid2, role: "user" } });
    check("SE-02 same-key-one-session", Number(sessCount[0]!.n) === 1 && userRows2 === 1 && hasEvent(evs2b, "meta"), `sessions=${sessCount[0]!.n} userRows=${userRows2}`);

    // SE-10 同键无 Last-Event-ID：从缓冲头补发（meta 起），不 410
    clearAiRate(admin.id);
    const res2c = await postSse(BASE, "/ai/chat", body2, b1.auth);
    const evs2c = await collect(res2c);
    check("SE-10 replay-from-head", res2c.status === 200 && evs2c[0]?.event === "meta" && hasEvent(evs2c, "done") && deltaText(evs2c) === deltaText(evs2), `first=${evs2c[0]?.event} n=${evs2c.length}`);

    // SE-03 超窗 410：把缓冲条目 ts 拨老 6min（年龄以条目 ts 为权威），所需事件超 5min 窗
    const aged = redisCli("EVAL", `local k=KEYS[1] local es=redis.call('LRANGE',k,0,-1) for i,v in ipairs(es) do local o=cjson.decode(v) o.ts=o.ts-360000 es[i]=cjson.encode(o) end redis.call('DEL',k) if #es>0 then redis.call('RPUSH',k,unpack(es)) end redis.call('EXPIRE',k,300) return #es`, "1", `kh:sse:${meta2.data.streamId}`);
    clearAiRate(admin.id);
    const res3 = await postSse(BASE, "/ai/chat", body2, b1.auth, undefined, meta2.id);
    const body3: any = await res3.json();
    check("SE-03 expired-410", res3.status === 410 && body3?.error?.code === "STREAM_EXPIRED" && body3?.error?.details?.messageId === meta2.data.messageId, `status=${res3.status} code=${body3?.error?.code} aged=${aged}`);

    // SE-04 persist 失败 → event:error INTERNAL，不发 done（开流后删会话制造 FK 失败）
    clearAiRate(admin.id);
    const crid4 = uuidv7();
    const res4 = await postSse(BASE, "/ai/page-ask", { pageId, message: LONG_Q, clientRequestId: crid4 }, b1.auth);
    const evs4: SseEv[] = [];
    let deleted4 = false;
    for await (const ev of sseEvents(res4)) {
      evs4.push(ev);
      if (ev.event === "meta" && !deleted4) {
        deleted4 = true;
        sessionIds.add(ev.data.sessionId); streamIds.add(ev.data.streamId);
        const dr = await fetch(`${BASE}/ai/sessions/${ev.data.sessionId}`, { method: "DELETE", headers: authHeaders(b1.auth) });
        if (dr.status !== 204) throw new Error(`删会话失败 ${dr.status}`);
      }
    }
    const err4 = evs4.find((e) => e.event === "error");
    check("SE-04 persist-fail-error", deleted4 && err4?.data?.code === "INTERNAL" && !hasEvent(evs4, "done"), `error=${err4?.data?.code} done=${hasEvent(evs4, "done")}`);

    // SE-05 跨用户：他人 streamId 取消 404；他人 page-ask 越权 403（ACL 先于绑定）
    clearAiRate(user2Id);
    const dr5 = await fetch(`${BASE}/ai/streams/${streamId1}`, { method: "DELETE", headers: authHeaders(b2.auth) });
    const res5 = await postSse(BASE, "/ai/page-ask", { pageId, message: "x", clientRequestId: crid1, sessionId: meta1.data.sessionId }, b2.auth);
    check("SE-05 cross-user-deny", dr5.status === 404 && res5.status === 403, `cancel=${dr5.status} pageAsk=${res5.status}`);

    // SE-06 显式取消：停生成、cancelled_at 标记、部分正文保留、不再发 done
    clearAiRate(admin.id);
    const crid6 = uuidv7();
    const ctrl6 = new AbortController();
    const res6 = await postSse(BASE, "/ai/page-ask", { pageId, message: LONG_Q, clientRequestId: crid6 }, b1.auth, ctrl6.signal);
    let meta6: SseEv | undefined;
    const evs6: SseEv[] = [];
    for await (const ev of sseEvents(res6)) {
      evs6.push(ev);
      if (ev.event === "meta") { meta6 = ev; sessionIds.add(ev.data.sessionId); streamIds.add(ev.data.streamId); }
      if (ev.event === "delta") {
        const dr = await fetch(`${BASE}/ai/streams/${meta6!.data.streamId}`, { method: "DELETE", headers: authHeaders(b1.auth) });
        if (dr.status !== 204) throw new Error(`取消失败 ${dr.status}`);
        break;
      }
    }
    const rest6 = await collect(res6);
    const row6 = await waitPersist(meta6!.data.messageId, 30_000);
    await new Promise((r) => setTimeout(r, 1500));
    const row6b = await prisma.chatMessage.findUniqueOrThrow({ where: { id: meta6!.data.messageId } });
    check("SE-06 cancel-stops", row6.cancelledAt !== null && row6.content.length > 0 && row6b.content === row6.content && !hasEvent(evs6, "done") && !hasEvent(rest6, "done"), `cancelled=${row6.cancelledAt !== null} len=${row6.content.length} stable=${row6b.content === row6.content}`);

    // SE-07 cookie 断连仍取消（M1 语义）：不落 assistant 行
    clearAiRate(admin.id);
    const crid7 = uuidv7();
    const ctrl7 = new AbortController();
    const res7 = await postSse(BASE, "/ai/page-ask", { pageId, message: LONG_Q, clientRequestId: crid7 }, cookieAuth, ctrl7.signal);
    let meta7: SseEv | undefined;
    for await (const ev of sseEvents(res7)) {
      if (ev.event === "meta") { meta7 = ev; sessionIds.add(ev.data.sessionId); streamIds.add(ev.data.streamId); }
      if (ev.event === "delta") { ctrl7.abort(); break; }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const row7 = await prisma.chatMessage.findUnique({ where: { id: meta7!.data.messageId } });
    check("SE-07 cookie-disconnect-cancels", res7.status === 200 && row7 === null, `assistantRow=${row7 === null ? "absent" : "present"}`);

    // SE-12 AI 限流 10/分/用户：守卫先于校验管道，空 body 前 10 次 400、第 11 次 429+Retry-After
    clearAiRate(admin.id);
    const codes: number[] = [];
    let retryAfter = "";
    for (let i = 0; i < 11; i++) {
      const r = await fetch(`${BASE}/ai/chat`, { method: "POST", headers: authHeaders(b1.auth), body: "{}" });
      codes.push(r.status);
      if (r.status === 429) retryAfter = r.headers.get("retry-after") ?? "";
      await r.body?.cancel();
    }
    clearAiRate(admin.id);
    check("SE-12 rate-10-per-min", codes.slice(0, 10).every((c) => c === 400) && codes[10] === 429 && retryAfter !== "", `codes=${codes.join(",")} retryAfter=${retryAfter}`);

    // SE-11 Redis 运行中故障降级：独立 Redis(6390) + 独立 API(4012)，生成中途 kill Redis → 流不断、重连 410。
    // （死 Redis 启动会卡住 bootstrap，故必须运行中故障；不触碰共享 kh-redis。）
    clearAiRate(admin.id);
    const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8" });
    redisContainer = "kh-probe-sse-redis";
    docker("rm", "-f", redisContainer);
    const runR = docker("run", "-d", "--name", redisContainer, "-p", "127.0.0.1:6390:6379", "redis:7.2-alpine");
    if (runR.status !== 0) throw new Error(`独立 Redis 启动失败: ${runR.stderr}`);
    let rUp = false;
    for (let i = 0; i < 20; i++) {
      if (docker("exec", redisContainer, "redis-cli", "ping").stdout?.trim() === "PONG") { rUp = true; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!rUp) throw new Error("独立 Redis 未就绪");
    const childEnv = { ...process.env, PORT: "4012", NODE_ENV: "development", REDIS_URL: "redis://127.0.0.1:6390", DATABASE_URL: process.env.DATABASE_URL!, KH_HOST_IP: process.env.KH_HOST_IP ?? "172.29.64.1" };
    const childLog = path.join(ROOT, "apps/api/probe_sse_4012.log");
    const childFd = fs.openSync(childLog, "w");
    child = spawn(process.execPath, ["dist/main.js"], { cwd: path.join(ROOT, "apps/api"), env: childEnv, stdio: ["ignore", childFd, childFd] });
    let up = false;
    for (let i = 0; i < 75; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (child.exitCode !== null) break;
      try {
        const h = await fetch("http://127.0.0.1:4012/health", { signal: AbortSignal.timeout(1500) });
        if (h.status === 200) { up = true; break; }
      } catch { /* 未就绪 */ }
    }
    fs.closeSync(childFd);
    if (!up) throw new Error(`4012 实例未就绪 exit=${child.exitCode}，日志：\n${fs.readFileSync(childLog, "utf8").slice(-2500)}`);
    const crid11 = uuidv7();
    const body11 = { pageId, message: LONG_Q, clientRequestId: crid11 };
    const res11 = await postSse("http://127.0.0.1:4012/api/v1", "/ai/page-ask", body11, b1.auth);
    const evs11: SseEv[] = [];
    let killed11 = false;
    for await (const ev of sseEvents(res11)) {
      evs11.push(ev);
      if (ev.event === "meta") { sessionIds.add(ev.data.sessionId); streamIds.add(ev.data.streamId); }
      if (ev.event === "delta" && !killed11) { killed11 = true; docker("kill", redisContainer); }
    }
    const meta11 = evs11.find((e) => e.event === "meta")!;
    await waitPersist(meta11.data.messageId);
    const res11b = await postSse("http://127.0.0.1:4012/api/v1", "/ai/page-ask", body11, b1.auth);
    check("SE-11 redis-down-degrade", up && killed11 && res11.status === 200 && hasEvent(evs11, "done") && res11b.status === 410, `stream=${res11.status} done=${hasEvent(evs11, "done")} reconnect=${res11b.status}`);

    // SE-13 能力标志随切片翻开
    const cfg: any = await (await fetch(`${BASE}/client/config`)).json();
    check("SE-13 sseResume-true", cfg?.capabilities?.sseResume === true, `sseResume=${cfg?.capabilities?.sseResume}`);
  } finally {
    if (child) { child.kill("SIGTERM"); await new Promise((r) => setTimeout(r, 1500)); if (child.exitCode === null) child.kill("SIGKILL"); }
    if (redisContainer) spawnSync("docker", ["rm", "-f", redisContainer], { encoding: "utf8" });
    fs.rmSync(path.join(ROOT, "apps/api/probe_sse_4012.log"), { force: true });
    // 还原 global chat 路由 + 撤 mock provider/服务器（共享配置精确回滚）
    if (origRoute) await prisma.modelRoute.update({ where: { scopeType_scopeId_purpose: { scopeType: "global", scopeId: "", purpose: "chat" } }, data: { providerId: origRoute.providerId, model: origRoute.model } }).catch(() => undefined);
    await prisma.modelProvider.deleteMany({ where: { id: mockProviderId } });
    mockServer?.close();
    // 清理：会话（级联消息/引用）→ 设备/cookie 会话 → 用户 → 空间（级联页/chunks）→ Redis 缓冲
    if (sessionIds.size) await prisma.chatSession.deleteMany({ where: { id: { in: [...sessionIds] } } });
    await prisma.deviceSession.deleteMany({ where: { id: { in: deviceIds } } });
    await prisma.session.delete({ where: { id: cookieSessionId } }).catch(() => undefined);
    await prisma.user.delete({ where: { id: user2Id } }).catch(() => undefined);
    await prisma.space.delete({ where: { id: spaceId } }).catch(() => undefined);
    for (const sid of streamIds) { redisCli("DEL", `kh:sse:${sid}`, `kh:sse:meta:${sid}`); }
    clearAiRate(admin.id); clearAiRate(user2Id);
    await prisma.$disconnect();
  }

  console.log(`\nPASS=${pass} FAIL=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });