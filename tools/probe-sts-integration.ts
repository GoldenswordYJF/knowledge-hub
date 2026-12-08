/**
 * #108 STS 集成探针：索引写入路 + 检索召回路端到端断言（真实 Prisma/ACL/Gateway/sidecar）。
 * 覆盖：默认关严格 no-op、开启写 token、sidecar 挂掉降级不阻塞索引、
 *       badge 出现/消失、ACL 非成员不可见、软删排除、无答案门禁不被绕过、查询侧时延。
 * 夹具（临时空间/页面/ outsider 用户）按精确 ID 自清。
 * 运行（apps/api 下；勿用 pnpm exec——实测其吞掉非零退出码）：
 *   DATABASE_URL=... KH_HOST_IP=172.29.64.1 ./node_modules/.bin/tsx ../../tools/probe-sts-integration.ts
 */
import "reflect-metadata";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { AclService } from "../apps/api/src/pages/acl.service";
import { SettingsService } from "../apps/api/src/settings/settings.service";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { SearchService } from "../apps/api/src/search/search.service";
import { IndexingService } from "../apps/api/src/indexing/indexing.service";
import { NotificationsService } from "../apps/api/src/notifications/notifications.service";
import { env } from "../apps/api/src/config/env";
import { uuidv7 } from "@kh/shared";

const admin = {
  id: "01a1f9a1-3e35-72b1-8409-41e5886f00d3",
  email: "admin@kh.local",
  name: "Admin",
  isSystemAdmin: true,
  kind: "member",
};
const goldSpaceId = "01a1fd42-0644-729c-8214-0c413e4ceea7";
const FIXTURE_Q = "量子退火基态命中率";
const MARKDOWN = `# 量子退火实验记录

## 实验目的
验证量子退火算法在组合优化问题上的采样效率，记录退火时间与解质量的关系。

## 实验步骤
第一步制备伊辛模型哈密顿量，第二步设置退火 schedule，第三步重复采样一千次并统计基态命中率。

## 结论
退火时间延长到二十微秒后基态命中率趋于饱和，继续延长收益有限。
`;

const results: { id: string; ok: boolean; detail: string }[] = [];
function check(id: string, ok: boolean, detail: string) {
  results.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
}
const setSts = (patch: Record<string, unknown>) => Object.assign(env.sts, patch);

async function main() {
  // 本探针隔离 STS 的边际影响：重排会改变候选集与 signal（bestRerankScore），恒定关闭。
  env.rag.rerankEnabled = false;
  const prisma = new PrismaService();
  const settings = new SettingsService(prisma);
  const acl = new AclService(prisma, settings);
  const gateway = new ModelGatewayService(prisma);
  const search = new SearchService(prisma, acl, gateway);
  const indexing = new IndexingService(prisma, gateway, new NotificationsService(prisma));

  // uuidv7 前 8 位是时间戳高位（约 65s 才变），取随机尾部避免相邻运行 slug 撞车。
  const suffix = uuidv7().replace(/-/g, "").slice(-8);
  const spaceId = uuidv7();
  const pageId = uuidv7();
  const outsiderId = uuidv7();
  const originalSts = { ...env.sts };

  try {
    await prisma.space.create({
      data: { id: spaceId, name: `STS探针-${suffix}`, slug: `sts-probe-${suffix}`, ownerId: admin.id },
    });
    await prisma.page.create({
      data: {
        id: pageId, spaceId, type: "note", title: "量子退火实验记录", status: "published",
        content: { schema: "note-v1", markdown: MARKDOWN }, createdBy: admin.id, updatedBy: admin.id,
      },
    });
    await prisma.user.create({
      data: {
        id: outsiderId, email: `sts-probe-outsider-${suffix}@kh.local`, name: "STS探针 outsider",
        passwordHash: "$2b$10$probe-only-not-a-real-hash-000000000000000000000",
      },
    });
    const outsider = { id: outsiderId, email: `sts-probe-outsider-${suffix}@kh.local`, name: "outsider", isSystemAdmin: false, kind: "member" };

    // ---- I-01 默认关：索引不写 token，行为与接入前一致 ----
    setSts({ enabled: false });
    const r1 = await indexing.indexPage(pageId);
    const nullTokens1 = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM chunks WHERE page_id = ${pageId}::uuid AND sts_tokens IS NOT NULL`;
    check("I-01", r1.stsEncoded === 0 && Number(nullTokens1[0]!.n) === 0 && r1.chunks > 0,
      `stsEncoded=${r1.stsEncoded} chunks=${r1.chunks} embedded=${r1.embedded} nonNullTokens=${nullTokens1[0]!.n}`);

    // ---- I-02 开启：新版本块全部带 token（长度=tokenCount×256），旧版本被清理 ----
    setSts({ enabled: true, baseUrl: originalSts.baseUrl });
    const r2 = await indexing.indexPage(pageId);
    const tokRows = await prisma.$queryRaw<{ n: bigint; bad: bigint; vers: bigint }[]>`
      SELECT count(*) AS n,
             count(*) FILTER (WHERE octet_length(sts_tokens) <> sts_token_count * 256 OR sts_token_count < 1) AS bad,
             count(DISTINCT index_version) AS vers
        FROM chunks WHERE page_id = ${pageId}::uuid`;
    check("I-02", r2.stsEncoded === r2.embedded && r2.embedded > 0 && Number(tokRows[0]!.n) === r2.chunks
      && Number(tokRows[0]!.bad) === 0 && Number(tokRows[0]!.vers) === 1 && r2.indexVersion === r1.indexVersion + 1,
      `stsEncoded=${r2.stsEncoded}/${r2.embedded} rows=${tokRows[0]!.n} badLen=${tokRows[0]!.bad} versions=${tokRows[0]!.vers} v${r1.indexVersion}→v${r2.indexVersion}`);

    // ---- S-01/S-02/S-03 召回路：关=无 badge 基线；开=有 sts badge；sidecar 挂=与基线逐字节一致 ----
    const dto = { q: FIXTURE_Q, spaceIds: [spaceId], limit: 10 };
    setSts({ enabled: false });
    const off1 = await search.search(admin, dto);
    const offJson = JSON.stringify(off1);
    check("S-01", off1.items.length > 0 && off1.items.every((i) => !i.badges.includes("sts")),
      `items=${off1.items.length} badges=${off1.items.map((i) => i.badges.join("+")).join("|")}`);

    setSts({ enabled: true, baseUrl: originalSts.baseUrl });
    const on1 = await search.search(admin, dto);
    check("S-02", on1.items.some((i) => i.badges.includes("sts")) && on1.items[0]?.pageId === pageId,
      `items=${on1.items.length} stsBadges=${on1.items.filter((i) => i.badges.includes("sts")).length} top1=${on1.items[0]?.pageId === pageId}`);

    // ---- S-04 ACL：非成员 outsider 在 STS 开启下仍不可见（此时 fixture token 在库） ----
    const outsiderRes = await search.search(outsider, dto);
    check("S-04", outsiderRes.items.length === 0, `outsider items=${outsiderRes.items.length}`);

    // ---- S-05 软删：STS 开启下被删页面不出现在任何召回路 ----
    await prisma.page.update({ where: { id: pageId }, data: { deletedAt: new Date() } });
    const deleted = await search.search(admin, dto);
    check("S-05", deleted.items.every((i) => i.pageId !== pageId), `afterSoftDelete items=${deleted.items.length} fixtureHits=${deleted.items.filter((i) => i.pageId === pageId).length}`);
    await prisma.page.update({ where: { id: pageId }, data: { deletedAt: null } });

    // ---- S-03 sidecar 挂：召回输出与关闭基线逐字节一致 ----
    setSts({ baseUrl: "http://127.0.0.1:9" });
    const dead = await search.search(admin, dto);
    check("S-03", JSON.stringify(dead) === offJson, `sidecarDown output ${JSON.stringify(dead) === offJson ? "==" : "!="} baseline(${offJson.length}B)`);

    // ---- I-03 开启但 sidecar 挂：索引仍成功，dense 完整，token 降级为 NULL ----
    const r3 = await indexing.indexPage(pageId);
    const nullTokens3 = await prisma.$queryRaw<{ n: bigint; emb: bigint }[]>`
      SELECT count(*) FILTER (WHERE sts_tokens IS NOT NULL) AS n, count(*) FILTER (WHERE embedding IS NOT NULL) AS emb
        FROM chunks WHERE page_id = ${pageId}::uuid`;
    check("I-03", r3.stsEncoded === 0 && r3.embedded > 0 && Number(nullTokens3[0]!.n) === 0 && Number(nullTokens3[0]!.emb) === r3.chunks,
      `stsEncoded=${r3.stsEncoded} embedded=${r3.embedded} nonNullTokens=${nullTokens3[0]!.n} withEmbedding=${nullTokens3[0]!.emb}/${r3.chunks}`);

    // ---- S-06 无答案门禁：无关问句在 STS 开/关下信号一致且低于阈值（门禁不被 STS 绕过） ----
    setSts({ baseUrl: originalSts.baseUrl });
    const unrelatedQ = "红烧肉的做法";
    setSts({ enabled: false });
    const gateOff = await search.ragRetrieve(admin, unrelatedQ, { spaceIds: [goldSpaceId], limit: 8 });
    setSts({ enabled: true });
    const gateOn = await search.ragRetrieve(admin, unrelatedQ, { spaceIds: [goldSpaceId], limit: 8 });
    check("S-06", gateOn.signal.strictSparseHits === 0
      && gateOn.signal.bestDenseSim !== null && gateOn.signal.bestDenseSim < env.rag.minDenseSim
      && JSON.stringify(gateOn.signal) === JSON.stringify(gateOff.signal),
      `off=${JSON.stringify(gateOff.signal)} on=${JSON.stringify(gateOn.signal)} threshold=${env.rag.minDenseSim}`);

    // ---- S-07 查询侧时延：gold 空间 STS 开/关各 3 次取中位，开销 <800ms ----
    const goldDto = { q: FIXTURE_Q, spaceIds: [goldSpaceId], limit: 10 };
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const timeRuns = async (n: number) => {
      const xs: number[] = [];
      for (let i = 0; i < n; i++) {
        const t0 = Date.now();
        await search.search(admin, goldDto);
        xs.push(Date.now() - t0);
      }
      return xs;
    };
    setSts({ enabled: false });
    const offMs = await timeRuns(3);
    setSts({ enabled: true, baseUrl: originalSts.baseUrl });
    const onMs = await timeRuns(3);
    const overhead = median(onMs) - median(offMs);
    check("S-07", overhead < 800, `off=${offMs.join("/")}ms on=${onMs.join("/")}ms medianOverhead=${overhead}ms`);
  } finally {
    setSts(originalSts);
    // 顺序关键：线上 worker 可能已把夹具页抽成知识点（evidence 引用 chunk，chunk 删除的
    // SET NULL 会撞 evidence 不可变触发器）。先删 page 级联 chunks+evidence，再删 space 级联知识产物。
    await prisma.$executeRaw`DELETE FROM knowledge_dirty_pages WHERE page_id = ${pageId}::uuid`;
    await prisma.$executeRaw`DELETE FROM knowledge_evidence WHERE page_id = ${pageId}::uuid`;
    await prisma.page.delete({ where: { id: pageId } }).catch((e) => console.error(`cleanup page: ${String(e)}`));
    await prisma.space.delete({ where: { id: spaceId } }).catch((e) => console.error(`cleanup space: ${String(e)}`));
    await prisma.user.delete({ where: { id: outsiderId } }).catch((e) => console.error(`cleanup user: ${String(e)}`));
    await prisma.$disconnect();
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\nPASS=${pass} FAIL=${results.length - pass}`);
  if (pass !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});