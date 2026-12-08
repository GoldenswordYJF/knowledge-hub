/**
 * 重排无答案门禁探针（bge-reranker-v2-m3 标定，阈值 env.rag.minRerankScore 缺省 0.02）：
 *  - 无关问句最高重排分须低于阈值（门禁触发，含稠密相似度漏网的 篮球/轮胎/xyzzy）；
 *  - 文件名/型号/标题直接证据与 关键词+类型过滤 命中须不低于阈值（不误杀）；
 *  - 纯过滤浏览（无关键词）不重排、无 bestRerankScore。
 * 运行（apps/api 下）：DATABASE_URL=... KH_HOST_IP=172.29.64.1 ./node_modules/.bin/tsx ../../tools/probe-rerank-gate.ts
 */
import "reflect-metadata";
import { PrismaService } from "../apps/api/src/prisma/prisma.service";
import { AclService } from "../apps/api/src/pages/acl.service";
import { SettingsService } from "../apps/api/src/settings/settings.service";
import { ModelGatewayService } from "../apps/api/src/model/model-gateway.service";
import { SearchService } from "../apps/api/src/search/search.service";
import { env } from "../apps/api/src/config/env";
const prisma = new PrismaService();
const settings = new SettingsService(prisma);
const acl = new AclService(prisma, settings);
const search = new SearchService(prisma, acl, new ModelGatewayService(prisma));
const user = { id: "01a1f9a1-3e35-72b1-8409-41e5886f00d3", email: "admin@kh.local", name: "Admin", isSystemAdmin: true, kind: "member" };
const spaceIds = ["01a1fd42-0644-729c-8214-0c413e4ceea7"];
let pass = 0, fail = 0;
function check(id: string, ok: boolean, detail: string) {
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${detail}`);
  ok ? pass++ : fail++;
}
(async () => {
  console.log("rerankEnabled=", env.rag.rerankEnabled, "minRerankScore=", env.rag.minRerankScore);
  const thr = env.rag.minRerankScore!;
  for (const q of ["红烧肉的做法", "篮球比赛规则", "xyzzy plugh 42", "如何更换汽车轮胎"]) {
    const r = await search.ragRetrieve(user, q, { spaceIds, limit: 8 });
    const s = r.signal.bestRerankScore;
    check(`gate-unrelated(${q})`, r.rerank === "applied" && s !== undefined && s < thr, `score=${s} thr=${thr}`);
  }
  for (const q of ["ug585-Zynq-7000-TRM.pdf", "DP83867", "无人机需求沟通"]) {
    const r = await search.ragRetrieve(user, q, { spaceIds, limit: 8 });
    const s = r.signal.bestRerankScore;
    check(`gate-direct(${q})`, r.rerank === "applied" && s !== undefined && s >= thr, `score=${s} thr=${thr}`);
  }
  for (const q of ["监测", "大坝", "芯片"]) {
    const r = await search.ragRetrieve(user, q, { spaceIds, limit: 8, types: ["file"] });
    const s = r.signal.bestRerankScore;
    check(`gate-filter(${q})`, r.rerank === "applied" && s !== undefined && s >= thr, `score=${s} thr=${thr}`);
  }
  const browse = await search.ragRetrieve(user, "", { spaceIds, limit: 8, types: ["file"] });
  check("gate-browse", browse.signal.bestRerankScore === undefined && browse.chunks.length > 0, `chunks=${browse.chunks.length}`);
  console.log(`PASS=${pass} FAIL=${fail}`);
  await prisma.$disconnect();
  process.exit(fail ? 1 : 0);
})();