/**
 * 非饱和 gold set 构建 + 边际价值测量：
 * 1) 12 条零/低词汇重叠的改写问句（paraphrase），先测 dense+sparse 基线；
 * 2) 基线未拿满（recall@10<1 或 top1  miss）的案例构成 hard set，落 tools/rag-gold-hard-v1.json；
 * 3) 在 hard set 上对比 base / +STS / +knowledge / +both 的 recall@10 / MRR / top1。
 * 运行（apps/api 下）：DATABASE_URL=... KH_HOST_IP=172.29.64.1 ./node_modules/.bin/tsx ../../tools/probe-gold-hard.ts
 */
import "reflect-metadata";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { AclService } from "../apps/api/src/pages/acl.service";
import { SettingsService } from "../apps/api/src/settings/settings.service";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { SearchService } from "../apps/api/src/search/search.service";
import { env } from "../apps/api/src/config/env";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const K = 10;
const spaceId = "01a1fd42-0644-729c-8214-0c413e4ceea7";
const user = {
  id: "01a1f9a1-3e35-72b1-8409-41e5886f00d3",
  email: "admin@kh.local",
  name: "Admin",
  isSystemAdmin: true,
  kind: "member",
};

const CANDIDATES: { id: string; query: string; relevantPages: string[] }[] = [
  { id: "H-01", query: "镜头成像清晰度用什么指标量化", relevantPages: ["01a207f3-41e5-717a-997d-2d7f2be912d3"] },
  { id: "H-02", query: "无人机上跑视觉算法选哪颗国产芯片", relevantPages: ["01a207d4-14a1-7ffe-8022-91fc543f78dc", "01a2156c-b0e1-7ef6-8d0c-d0c5183532e4"] },
  { id: "H-03", query: "点云地图建图内存占用太大怎么优化", relevantPages: ["01a207dd-6f7d-7cae-acc5-b453929b2022"] },
  { id: "H-04", query: "动态环境下视觉定位漂移的解决办法", relevantPages: ["01a210f5-c664-7a9b-a002-0a4f9ad18457"] },
  { id: "H-05", query: "换了以太网物理层芯片后硬件设计要改什么", relevantPages: ["01a1fddf-a64e-733e-9327-76bd5b7990f2"] },
  { id: "H-06", query: "长时间大范围空中监视用什么轻量光电设备", relevantPages: ["01a210e5-76ce-7e09-9c99-c7714cb90f87"] },
  { id: "H-07", query: "图像传感器寄存器配置和接口调试常见坑", relevantPages: ["01a2158c-a911-7133-8f28-06fe52c246cf", "01a21568-9281-778b-b846-c66059a7ce47"] },
  { id: "H-08", query: "固定翼垂直起降飞行仿真软件怎么搭", relevantPages: ["01a210d2-850e-76c1-9345-4c069b7e791a"] },
  { id: "H-09", query: "大坝渗压和位移的自动化监测方案", relevantPages: ["01a1fe4b-1790-7f3e-ae06-9e7bf72b7062"] },
  { id: "H-10", query: "多摄像头模组色彩不一致怎么调", relevantPages: ["01a210c2-24d0-7a9e-b520-2505c5ab5b97"] },
  { id: "H-11", query: "Zynq 器件的封装和引脚规格去哪查", relevantPages: ["01a1fde2-d8a2-7068-8fe6-ff6c037785d1"] },
  { id: "H-12", query: "小参数量的模型为什么能上开源热榜", relevantPages: ["01a21263-cc75-7b6a-9ad9-3858096c8679"] },
];

function recallAtK(items: { pageId: string }[], relevant: string[], k: number) {
  const top = new Set(items.slice(0, k).map((i) => i.pageId));
  const rel = new Set(relevant);
  return new Set([...rel].filter((p) => top.has(p))).size / rel.size;
}
function mrr(items: { pageId: string }[], relevant: string[], k: number) {
  const top = items.slice(0, k).map((i) => i.pageId);
  const rel = new Set(relevant);
  for (let i = 0; i < top.length; i++) if (rel.has(top[i])) return 1 / (i + 1);
  return 0;
}
function top1(items: { pageId: string }[], relevant: string[]) {
  return relevant.includes(items[0]?.pageId) ? 1 : 0;
}

async function main() {
  const prisma = new PrismaService();
  const settings = new SettingsService(prisma);
  const acl = new AclService(prisma, settings);
  const gateway = new ModelGatewayService(prisma);
  const search = new SearchService(prisma, acl, gateway);
  const filters = { types: [], kinds: [] };

  const evalCases = async (cases: typeof CANDIDATES) => {
    const rows = [];
    for (const c of cases) {
      const r = await (search as any).run(user, c.query, [spaceId], filters, 0, 30);
      rows.push({
        id: c.id, query: c.query,
        recall: recallAtK(r.items, c.relevantPages, K),
        mrr: mrr(r.items, c.relevantPages, K),
        top1: top1(r.items, c.relevantPages),
        stsHits: r.items.filter((i: any) => i.badges?.includes("sts")).length,
        knowledgeHits: r.items.filter((i: any) => i.badges?.includes("knowledge")).length,
      });
    }
    return rows;
  };
  const summarize = (rows: Awaited<ReturnType<typeof evalCases>>) => ({
    recallAt10: rows.reduce((a, r) => a + r.recall, 0) / rows.length,
    mrr: rows.reduce((a, r) => a + r.mrr, 0) / rows.length,
    top1: rows.reduce((a, r) => a + r.top1, 0) / rows.length,
  });

  // 阶段 1：纯 dense+sparse 基线，筛出未饱和案例。
  env.sts.enabled = false;
  env.knowledge.recallEnabled = false;
  const baseAll = await evalCases(CANDIDATES);
  const hard = CANDIDATES.filter((c) => {
    const r = baseAll.find((b) => b.id === c.id)!;
    return r.recall < 1 || r.top1 === 0;
  });
  console.log(JSON.stringify({ phase: "baseline", candidates: baseAll, hardIds: hard.map((c) => c.id) }, null, 2));

  if (hard.length === 0) {
    console.log("HARD_SET_EMPTY: dense+sparse 对全部改写问句仍饱和，需更抽象的问句或更大语料。");
    await prisma.$disconnect();
    return;
  }

  // 阶段 2：hard set 上对比四种路由组合。
  const base = await evalCases(hard);
  env.sts.enabled = true;
  const withSts = await evalCases(hard);
  env.sts.enabled = false;
  env.knowledge.recallEnabled = true;
  const withKnowledge = await evalCases(hard);
  env.sts.enabled = true;
  const withBoth = await evalCases(hard);
  env.sts.enabled = false;
  env.knowledge.recallEnabled = false;

  const manifest = {
    schemaVersion: 1,
    datasetId: "rag-hard-paraphrase-v1",
    status: "provisional",
    createdAt: new Date().toISOString(),
    annotation: {
      annotatorCount: 1, annotators: ["assistant-single"], verified: false, agreement: null,
      note: "零/低词汇重叠改写问句；入选条件=dense+sparse 基线 recall@10<1 或 top1 miss。单人 provisional。",
    },
    corpus: { spaceId },
    cases: hard.map((c) => ({ ...c, kind: "paraphrase" })),
  };
  const outPath = join(__dirname, "rag-gold-hard-v1.json");
  writeFileSync(outPath, JSON.stringify(manifest, null, 2));

  console.log(JSON.stringify({
    phase: "marginal",
    hardCases: hard.length,
    manifest: outPath,
    base: summarize(base),
    sts: summarize(withSts),
    knowledge: summarize(withKnowledge),
    both: summarize(withBoth),
    rows: { base, sts: withSts, knowledge: withKnowledge, both: withBoth },
  }, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});