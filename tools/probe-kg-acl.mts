// KG-A07 边级 ACL + L1 话题管线探针（提案 §3.1 五条过滤规则、§7.1 KG-A07）。
// 全程假模型/假嵌入侧车，不依赖 8080~8084，也不碰现网数据：专用探针空间，退出即删。
// 运行（WSL 内）：
//   wsl.exe -d ubuntu-fpga -- bash -lc 'cd /mnt/d/Models/knowledge-hub && pnpm --filter @kh/api exec tsx ../../tools/probe-kg-acl.mts'
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

process.env.DATABASE_URL ??= "postgresql://kh:change_me_pg@localhost:5432/kh";

const { PrismaService } = await import("../apps/api/src/prisma/prisma.service");
const { AclService } = await import("../apps/api/src/pages/acl.service");
const { GraphService } = await import("../apps/api/src/graph/graph.service");
const { TopicService } = await import("../apps/api/src/topics/topic.service");
const { env } = await import("../apps/api/src/config/env");

// 子进程模式：只回答「KH_TOPICS=0 是否真的在启动快照里关掉了话题层」，不碰数据库。
if (process.env.KH_PROBE_GATE === "1") {
  console.log(env.topics.enabled ? "GATE on" : "GATE off");
  process.exit(0);
}

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
  if (ok) passed++;
  else { failed++; throw new Error(`probe assertion failed: ${name}${detail ? ` — ${detail}` : ""}`); }
}
/** 反向用例：期望抛错。抛了就 PASS 并返回原因，没抛就 FAIL。 */
async function checkThrows(name: string, fn: () => Promise<unknown>, verify?: (error: unknown) => boolean): Promise<void> {
  let reason: unknown;
  let threw = false;
  try { await fn(); } catch (error) { threw = true; reason = error; }
  const status = (reason as { getStatus?: () => number })?.getStatus?.();
  check(name, threw && (verify ? verify(reason) : true), threw ? `错误对象 status=${status ?? "-"}` : "预期抛错，实际正常返回");
  console.log(`      捕获 ${(reason as Error)?.name ?? typeof reason} status=${status ?? "-"} msg=${String((reason as Error)?.message ?? reason).slice(0, 120)}`);
}
/** 反向用例：期望不抛错。 */
async function checkNoThrow(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
    check(name, true);
  } catch (error) {
    check(name, false, `预期成功，实际抛 ${String((error as Error)?.message ?? error).slice(0, 160)}`);
  }
}
/** 中文名比较一律走同一排序，别把码点顺序当断言。 */
const setEq = (got: string[], want: string[]) => got.slice().sort().join(",") === want.slice().sort().join(",");
const pair = (a: string, b: string) => [a, b].sort().join("|");

const OWNER = "10000000-0000-0000-0000-0000000000b1";
const OUTSIDER = "10000000-0000-0000-0000-0000000000b2";
const ownerActor = { id: OWNER, email: "owner@acl.kh.local", name: "owner", isSystemAdmin: false, kind: "member" } as never;
const outsiderActor = { id: OUTSIDER, email: "out@acl.kh.local", name: "out", isSystemAdmin: false, kind: "member" } as never;
const adminActor = { id: OWNER, email: "owner@acl.kh.local", name: "owner", isSystemAdmin: true, kind: "member" } as never;

const prisma = new PrismaService();
const jobs: Array<{ spaceId: string; pageIds: string[]; batch: number }> = [];
const producer = { enqueue: async (job: { spaceId: string; pageIds: string[]; batch: number }) => { jobs.push(job); } };

// ---- 假模型：话题从 chunk 文本里的 `#T名称#L层级#` 标记还原，chunkId 用真实 ID ----
let chatCalls = 0;
let failChat = false;
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw) as { input?: string[]; messages?: Array<{ content: string }> };
    if (req.url?.endsWith("/embeddings")) {
      // 每个名字一条单热向量：既非零向量，又不会把不同话题判成 cos≈1 的合并候选。
      const texts = body.input ?? [];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: texts.map((t, i) => ({ index: i, embedding: oneHot(`${t}:${i}`) })) }));
      return;
    }
    chatCalls++;
    if (failChat) { res.statusCode = 503; res.end("probe model unavailable"); return; }
    const prompt = body.messages?.at(-1)?.content ?? "";
    const payload = JSON.parse(prompt) as { chunks?: Array<{ chunkId: string; text: string }> };
    const byTopic = new Map<string, { level: string; ids: string[] }>();
    for (const c of payload.chunks ?? []) {
      for (const m of c.text.match(/#T([^#]+)#L([^#]+)#/g) ?? []) {
        const mm = /#T([^#]+)#L([^#]+)#/.exec(m)!;
        const name = mm[1]!.trim();
        const cur = byTopic.get(name) ?? { level: mm[2]!.trim(), ids: [] };
        cur.ids.push(c.chunkId);
        byTopic.set(name, cur);
      }
    }
    const topics = [...byTopic].map(([name, v]) => ({ name, level: v.level, definition: `${name} 的定义`, aliases: [], chunkIds: v.ids, core: true }));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ topics }) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
  } catch (error) {
    res.statusCode = 500;
    res.end(String(error));
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
assert(addr && typeof addr !== "string");
const base = `http://127.0.0.1:${addr.port}/v1`;

function oneHot(text: string): number[] {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = ((h ^ text.charCodeAt(i)) * 16777619) >>> 0;
  const v = new Array(1024).fill(0);
  v[h % 1024] = 1;
  return v;
}

const gateway = {
  resolve: async (_scope: string, _id: string, purpose: string) => ({
    providerId: randomUUID(), providerName: "probe", kind: purpose === "embedding" ? "embedding" : "chat",
    baseUrl: base, apiBaseUrl: base, model: "probe", params: {}, cloud: false,
  }),
};

const topics = new TopicService(prisma as never, gateway as never, producer as never);
const acl = new AclService(prisma as never);
const settings = { get: async () => ({ graph: { crossSpace: false } }) };
const graph = new GraphService(prisma as never, acl as never, settings as never);

const spaceId = randomUUID();
const pageIds: Record<string, string> = {};

/** 一篇文档：正文块里带 `#T话题#L层级#` 标记；同一块上的两个话题才会出 cooccur 边。 */
async function seedPage(title: string, chunks: string[]) {
  const pageId = randomUUID();
  pageIds[title] = pageId;
  const content = JSON.stringify({ schema: "markdown-v1", markdown: chunks.join("\n\n") });
  await prisma.$executeRaw`
    INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by,revision,indexed_revision,index_version,indexed_content_hash)
    VALUES (${pageId}::uuid,${spaceId}::uuid,'note',${title},${content}::jsonb,${OWNER}::uuid,${OWNER}::uuid,1,1,1,
            encode(sha256(convert_to(${content}::text,'UTF8')),'hex'))`;
  for (const [i, text] of chunks.entries()) {
    await prisma.$executeRaw`
      INSERT INTO chunks (id,page_id,ordinal,index_version,title,heading_path,text,token_count,anchor)
      VALUES (${randomUUID()}::uuid,${pageId}::uuid,${i},1,${title},${`第 ${i + 1} 节`},${text},30,'{}'::jsonb)`;
  }
  await prisma.$executeRaw`
    INSERT INTO knowledge_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason)
    SELECT id,space_id,revision,index_version,encode(sha256(convert_to(content::text,'UTF8')),'hex'),'edited'
      FROM pages WHERE id=${pageId}::uuid`;
}

/** 话题视图的边集合，归一成无序对，避免依赖 uuid 方向。 */
function edgeKeys(view: { nodes: Array<{ id: string; name: string }>; edges: Array<{ from: string; to: string; kind: string }> }) {
  const nm = new Map(view.nodes.map((n) => [n.id, n.name]));
  return view.edges.map((e) => `${pair(nm.get(e.from) ?? "?", nm.get(e.to) ?? "?")}@${e.kind}`).sort();
}

try {
  await prisma.$connect();
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${OWNER}::uuid,'owner@acl.kh.local','owner','x') ON CONFLICT (id) DO NOTHING`;
  await prisma.$executeRaw`INSERT INTO users (id,email,name,password_hash) VALUES (${OUTSIDER}::uuid,'out@acl.kh.local','out','x') ON CONFLICT (id) DO NOTHING`;
  await prisma.$executeRaw`INSERT INTO spaces (id,name,slug,owner_id) VALUES (${spaceId}::uuid,'KG k3 ACL probe',${`kg-k3-acl-${spaceId.slice(0, 8)}`},${OWNER}::uuid)`;
  await prisma.$executeRaw`INSERT INTO space_members (space_id,user_id,role) VALUES (${spaceId}::uuid,${OWNER}::uuid,'admin'),(${spaceId}::uuid,${OUTSIDER}::uuid,'viewer')`;

  // A/C 对 OUTSIDER 可见，B/D 显式 page_acl='none'
  await seedPage("ACL-A", [
    "侦察平台正文 #T共享话题#L方案# #T桥话题#L实现#",
    "第二处引用 #T共享话题#L方案#",
    "第三处引用 #T共享话题#L方案#",
  ]);
  await seedPage("ACL-B", ["越权文档 #T共享话题#L方案# #T桥话题#L实现#"]);
  await seedPage("ACL-C", ["公开说明 #T独立话题#L参数# #T共享话题#L方案#"]);
  await seedPage("ACL-D", ["另一篇越权文档 #T仅乙话题#L器件# #T桥话题#L实现#"]);
  await prisma.$executeRaw`INSERT INTO page_acl (page_id,user_id,level,granted_by) VALUES (${pageIds["ACL-B"]!}::uuid,${OUTSIDER}::uuid,'none',${OWNER}::uuid)`;
  await prisma.$executeRaw`INSERT INTO page_acl (page_id,user_id,level,granted_by) VALUES (${pageIds["ACL-D"]!}::uuid,${OUTSIDER}::uuid,'none',${OWNER}::uuid)`;

  // ---- 01~03 脏页镜像（触发器） ----
  const mirrored = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_dirty_pages WHERE space_id = ${spaceId}::uuid`;
  check("ACL-01 知识层脏页自动镜像到话题层", Number(mirrored[0]!.n) === 4, `实测 ${mirrored[0]!.n}/4`);

  await prisma.$executeRaw`UPDATE kg_topic_dirty_pages SET attempts = 2, next_attempt_at = now() + interval '1 hour' WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET reason = 'acl_changed' WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  const afterSame = await prisma.$queryRaw<{ attempts: number; next: Date | null }[]>`SELECT attempts, next_attempt_at AS next FROM kg_topic_dirty_pages WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  check("ACL-02 同指纹重复标记不冲掉话题层退避", afterSame[0]!.attempts === 2 && !!afterSame[0]!.next, JSON.stringify(afterSame[0]));
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET index_version = 2 WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  const afterNew = await prisma.$queryRaw<{ attempts: number; next: Date | null; iv: number }[]>`SELECT attempts, next_attempt_at AS next, index_version AS iv FROM kg_topic_dirty_pages WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  check("ACL-03 指纹推进即重置为待抽", afterNew[0]!.attempts === 0 && afterNew[0]!.next === null && afterNew[0]!.iv === 2, JSON.stringify(afterNew[0]));
  await prisma.$executeRaw`UPDATE kg_topic_dirty_pages SET index_version = 1, attempts = 0, next_attempt_at = NULL, dirty_at = now() WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;
  await prisma.$executeRaw`UPDATE knowledge_dirty_pages SET index_version = 1, dirty_at = now() WHERE page_id = ${pageIds["ACL-C"]!}::uuid`;

  // ---- 04~05 派发：只限本探针空间，不动现网游标 ----
  const before = jobs.length;
  await topics.reconcile({ spaceId });
  const mine = jobs.filter((j) => j.spaceId === spaceId);
  check("ACL-04 对账按空间聚批派发（上限 batchPages）", jobs.length === before + 1 && mine.length === 1 && mine[0]!.pageIds.length === 4,
    `新增任务 ${jobs.length - before}，本空间 ${JSON.stringify(mine.map((j) => j.pageIds.length))}`);
  const leased = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_dirty_pages WHERE space_id = ${spaceId}::uuid AND attempts = 1 AND next_attempt_at > now()`;
  const jobsAfterFirst = jobs.length;
  await topics.reconcile({ spaceId });
  check("ACL-05 派发即租约，重复对账不双派", Number(leased[0]!.n) === 4 && jobs.length === jobsAfterFirst,
    `leased=${leased[0]!.n}/4 任务数 ${jobsAfterFirst}→${jobs.length}`);

  // ---- 06~09 抽取落库 ----
  const all = (await prisma.$queryRaw<{ page_id: string }[]>`SELECT page_id FROM kg_topic_dirty_pages WHERE space_id = ${spaceId}::uuid`).map((r) => r.page_id);
  await topics.process({ spaceId, pageIds: all, batch: 1, attempt: 1 });
  const leftDirty = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_dirty_pages WHERE space_id = ${spaceId}::uuid`;
  check("ACL-06 处理完成后脏页消费干净", Number(leftDirty[0]!.n) === 0, `残留 ${leftDirty[0]!.n}`);

  const topicRows = await prisma.$queryRaw<{ name: string; level: string; docs: number; cores: number }[]>`
    SELECT t.name, t.level, t.doc_count AS docs,
           (SELECT count(*)::int FROM kg_topic_docs d WHERE d.topic_id = t.id AND d.core) AS cores
      FROM kg_topics t WHERE t.space_id = ${spaceId}::uuid AND t.status = 'active'`;
  check("ACL-07 话题按 (名,层级) 归并落库", setEq(topicRows.map((r) => r.name), ["共享话题", "桥话题", "独立话题", "仅乙话题"]),
    topicRows.map((r) => r.name).join(","));
  check("ACL-08 共享话题合并了三篇文档的指针", topicRows.find((r) => r.name === "共享话题")?.docs === 3,
    JSON.stringify(topicRows.map((r) => [r.name, r.docs])));
  check("ACL-09 命中 3 块判核心、单块不判核心", topicRows.find((r) => r.name === "共享话题")?.cores === 1
    && topicRows.find((r) => r.name === "桥话题")?.cores === 0, JSON.stringify(topicRows.map((r) => [r.name, r.cores])));
  const embedded = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topics WHERE space_id = ${spaceId}::uuid AND embedding IS NOT NULL`;
  const cands = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topics WHERE space_id = ${spaceId}::uuid AND merged_into IS NOT NULL`;
  check("ACL-10 正交假向量不误报合并候选", Number(embedded[0]!.n) === 4 && Number(cands[0]!.n) === 0, `向量=${embedded[0]!.n} 候选=${cands[0]!.n}`);

  // ---- 11~12 三类边语义 ----
  const edgeRows = await prisma.$queryRaw<{ src: string; dst: string; kind: string; docs: string[]; weight: number }[]>`
    SELECT s.name AS src, d.name AS dst, e.kind, e.weight,
           ARRAY(SELECT p.title FROM unnest(e.support_docs) x JOIN pages p ON p.id = x) AS docs
      FROM kg_topic_edges e JOIN kg_topics s ON s.id = e.src_topic_id JOIN kg_topics d ON d.id = e.dst_topic_id
     WHERE e.space_id = ${spaceId}::uuid`;
  const co = edgeRows.filter((e) => e.kind === "cooccur").map((e) => `${pair(e.src, e.dst)}:${e.docs.sort().join("+")}`).sort();
  check("ACL-11 同块共现才出 cooccur 边，支持文档即共现页", co.join(",") ===
    ["共享话题|桥话题:ACL-A+ACL-B", "共享话题|独立话题:ACL-C", "仅乙话题|桥话题:ACL-D"].sort().join(","), JSON.stringify(co));
  check("ACL-12 跨文档共现未达下限不出 normalized 边", !edgeRows.some((e) => e.kind === "normalized"), JSON.stringify(edgeRows.map((e) => e.kind)));
  const dangling = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM kg_topic_edges e
     WHERE e.space_id = ${spaceId}::uuid
       AND (cardinality(e.support_docs) = 0
            OR EXISTS (SELECT 1 FROM unnest(e.support_docs) d WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = d AND p.deleted_at IS NULL)))`;
  check("ACL-13 支持文档非空且无悬挂/软删页号", Number(dangling[0]!.n) === 0, `异常 ${dangling[0]!.n} 条`);

  // ---- 14~18 边级 ACL ----
  const adminView = await graph.topicGraph(adminActor, { spaceIds: [spaceId] });
  const outView = await graph.topicGraph(outsiderActor, { spaceIds: [spaceId] });
  check("ACL-14 管理员看到全部 4 个话题", setEq(adminView.nodes.map((n) => n.name), ["共享话题", "桥话题", "独立话题", "仅乙话题"]),
    adminView.nodes.map((n) => n.name).join(","));
  check("ACL-15 越权页独有的话题整节点消失", setEq(outView.nodes.map((n) => n.name), ["共享话题", "桥话题", "独立话题"]),
    outView.nodes.map((n) => n.name).join(","));
  check("ACL-16 支持文档全被拒的边不出现", edgeKeys(adminView).length === 3 && edgeKeys(outView).every((k) => !k.includes("仅乙"))
    && edgeKeys(outView).length === 2, JSON.stringify({ admin: edgeKeys(adminView), out: edgeKeys(outView) }));
  check("ACL-17 有一条可见支持文档即放行该边", edgeKeys(outView).includes("共享话题|桥话题@cooccur"), JSON.stringify(edgeKeys(outView)));
  const bridgeOut = outView.nodes.find((n) => n.name === "桥话题");
  const bridgeAdmin = adminView.nodes.find((n) => n.name === "桥话题");
  check("ACL-18 话题的文档数只按可见文档计", bridgeOut?.docs === 1 && bridgeAdmin?.docs === 3, `可见 ${bridgeOut?.docs} / 全部 ${bridgeAdmin?.docs}`);
  const deg = new Map<string, number>();
  for (const e of outView.edges) { deg.set(e.from, (deg.get(e.from) ?? 0) + 1); deg.set(e.to, (deg.get(e.to) ?? 0) + 1); }
  check("ACL-19 度数在过滤后的子图上算", outView.nodes.every((n) => n.degree === (deg.get(n.id) ?? 0)));
  check("ACL-20 越权页的存在不在 payload 里留下任何痕迹", !JSON.stringify(outView).includes(pageIds["ACL-B"]!) && !JSON.stringify(outView).includes(pageIds["ACL-D"]!));

  // ---- 21~22 link 边 + 重建幂等 ----
  await prisma.$executeRaw`
    INSERT INTO page_edges (id,src_page_id,dst_page_id,kind,weight,tier)
    VALUES (${randomUUID()}::uuid,${pageIds["ACL-C"]!}::uuid,${pageIds["ACL-A"]!}::uuid,'link',1,'candidate')`;
  const afterLink = await topics.rebuild(spaceId);
  const linkKeys = edgeKeys(await graph.topicGraph(adminActor, { spaceIds: [spaceId] })).filter((k) => k.endsWith("@link"));
  check("ACL-21 双链两端话题两两长出 link 边（同名自环除外）", setEq(linkKeys, [
    `${pair("独立话题", "共享话题")}@link`, `${pair("独立话题", "桥话题")}@link`, `${pair("共享话题", "桥话题")}@link`]), JSON.stringify(linkKeys));
  const beforeCount = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_edges WHERE space_id = ${spaceId}::uuid`;
  const afterRebuild = await topics.rebuild(spaceId);
  const afterCount = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_edges WHERE space_id = ${spaceId}::uuid`;
  check("ACL-22 重算边幂等（不翻倍、不漏算）",
    Number(beforeCount[0]!.n) === Number(afterCount[0]!.n) && afterRebuild === Number(afterCount[0]!.n),
    `${beforeCount[0]!.n} → ${afterCount[0]!.n}，rebuild 返回 ${afterRebuild}`);

  // ---- 23~26 合并候选 + 否决 + 确认 ----
  // 候选判据要求「同层级 + 归一名不同 + cos≥阈值」，所以把 独立话题 改成 桥话题 的同级同名级副本。
  await prisma.$executeRaw`
    UPDATE kg_topics SET embedding = (SELECT t.embedding FROM kg_topics t WHERE t.space_id = ${spaceId}::uuid AND t.name = '桥话题')
     WHERE space_id = ${spaceId}::uuid AND name = '独立话题'`;
  const renamed = await prisma.$executeRaw`
    UPDATE kg_topics SET name = '桥话题别名', normalized_name = '桥话题别名', level = '实现'
     WHERE space_id = ${spaceId}::uuid AND name = '独立话题'`;
  await topics.rebuild(spaceId);
  const cand = await prisma.$queryRaw<{ id: string; name: string; merged_into: string | null }[]>`
    SELECT id, name, merged_into FROM kg_topics WHERE space_id = ${spaceId}::uuid AND merged_into IS NOT NULL`;
  check("ACL-23 同层级同向量改名后才成候选（前置条件由改名成立）", renamed === 1 && cand.length === 1 && cand[0]!.name === "桥话题别名",
    JSON.stringify(cand.map((c) => c.name)));
  const candKeep = await prisma.$queryRaw<{ status: string; keep: string | null }[]>`
    SELECT t.status, k.name AS keep FROM kg_topics t LEFT JOIN kg_topics k ON k.id = t.merged_into WHERE t.id = ${cand[0]!.id}::uuid`;
  check("ACL-24 候选只打标：状态仍 active 且指向文档多的保留行", candKeep[0]?.status === "active" && candKeep[0]?.keep === "桥话题",
    JSON.stringify(candKeep[0]));
  const candId = cand[0]!.id;
  await checkNoThrow("ACL-25 否决调用正常返回", () => topics.rejectMerge(candId));
  const rejected = await prisma.$queryRaw<{ merged: string | null; rej: string[] }[]>`
    SELECT merged_into AS merged, ARRAY(SELECT jsonb_array_elements_text(merge_rejected)) AS rej
      FROM kg_topics WHERE id = ${candId}::uuid`;
  await topics.rebuild(spaceId);
  const again = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topics WHERE id = ${candId}::uuid AND merged_into IS NOT NULL`;
  check("ACL-26 否决留痕：候选清空且重算不再提同一对", rejected[0]!.merged === null && rejected[0]!.rej.length === 1 && Number(again[0]!.n) === 0,
    JSON.stringify(rejected[0]));
  await checkThrows("ACL-27 无候选时确认接口报 404", () => topics.confirmMerge(candId),
    (e) => (e as { getStatus?: () => number }).getStatus?.() === 404);

  // ---- 28 软删文档后支持边收敛 ----
  await prisma.$executeRaw`UPDATE pages SET deleted_at = now() WHERE id = ${pageIds["ACL-D"]!}::uuid`;
  await topics.rebuild(spaceId);
  const dEdge = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM kg_topic_edges e WHERE e.space_id = ${spaceId}::uuid AND ${pageIds["ACL-D"]!}::uuid = ANY(e.support_docs)`;
  check("ACL-28 软删文档不再贡献支持边", Number(dEdge[0]!.n) === 0, `残留 ${dEdge[0]!.n}`);

  // ---- 28~31 失败退避 / 开关 ----
  await prisma.$executeRaw`
    INSERT INTO kg_topic_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason,attempts,dirty_at)
    SELECT id,space_id,revision,index_version,encode(sha256(convert_to(content::text,'UTF8')),'hex'),'edited',0,now()
      FROM pages WHERE id=${pageIds["ACL-A"]!}::uuid
    ON CONFLICT (page_id) DO UPDATE SET attempts = 0, next_attempt_at = NULL, dirty_at = now()`;
  failChat = true;
  let failStat: { pages: number; failed: number; edges: number } | null = null;
  await checkNoThrow("ACL-29 模型不可用时 process 不抛穿（单页失败不炸整批）", async () => {
    failStat = await topics.process({ spaceId, pageIds: [pageIds["ACL-A"]!], batch: 2, attempt: 2 });
  });
  failChat = false;
  check("ACL-30 失败页计入 failed 且脏行保留并登记退避", (failStat?.failed ?? 0) === 1 && (failStat?.pages ?? 0) === 0
    && Number((await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_dirty_pages WHERE page_id = ${pageIds["ACL-A"]!}::uuid AND next_attempt_at > now()`)[0]!.n) === 1,
    JSON.stringify(failStat));
  const okStat = await topics.process({ spaceId, pageIds: [pageIds["ACL-A"]!], batch: 2, attempt: 2 });
  const recovered = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM kg_topic_dirty_pages WHERE page_id = ${pageIds["ACL-A"]!}::uuid`;
  check("ACL-31 恢复后重跑消费该脏行", okStat.failed === 0 && okStat.pages === 1 && Number(recovered[0]!.n) === 0, JSON.stringify(okStat));

  // ---- 31~32 开关 ----
  // env 是启动时的 `as const` 快照，进程中途改 process.env 无效，故分两段验：
  // 子进程验「变量确实关掉标志」，进程内翻快照验「关掉后消费者确实空转」，两段都缺就看不出是哪半坏的。
  const gate = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!], {
    env: { ...process.env, KH_TOPICS: "0", KH_PROBE_GATE: "1" },
    encoding: "utf8",
    timeout: 120_000,
  });
  check("ACL-32 KH_TOPICS=0 启动即关闭话题层", (gate.stdout ?? "").includes("GATE off"), `${gate.stdout ?? ""}|${String(gate.stderr).slice(0, 200)}`);
  const flagBox = env.topics as { enabled: boolean };
  flagBox.enabled = false;
  const beforeOff = jobs.length;
  const off = await topics.process({ spaceId, pageIds: [pageIds["ACL-A"]!], batch: 1, attempt: 1 });
  await topics.reconcile({ spaceId });
  flagBox.enabled = true;
  check("ACL-33 开关关闭时消费者空转：不派发、不落库、不重算边",
    jobs.length === beforeOff && off.pages === 0 && off.topics === 0 && off.failed === 0 && off.edges === 0, JSON.stringify(off));

  check("ACL-34 假模型确实被调用过（管线不是空转）", chatCalls > 0, `chatCalls=${chatCalls}`);
} finally {
  await prisma.$executeRaw`DELETE FROM spaces WHERE id = ${spaceId}::uuid`.catch(() => undefined);
  await prisma.$executeRaw`DELETE FROM users WHERE id IN (${OWNER}::uuid,${OUTSIDER}::uuid)`.catch(() => undefined);
  await prisma.$disconnect();
  server.close();
}

console.log(`\nKG-A07 ACL 探针：PASS=${passed} FAIL=${failed}`);
process.exit(failed ? 1 : 0);
