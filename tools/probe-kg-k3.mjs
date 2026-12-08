// K3 话题抽取器的离线单元探针：判据、放宽、上限裁剪（不联网、不写库）。
// 运行（WSL 内，需先 pnpm --filter @kh/api build）：
//   wsl.exe -d ubuntu-fpga -- bash -c 'cd /mnt/d/Projects/Homework/knowledge-hub && node tools/probe-kg-k3.mjs'
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const apiDist = path.join(here, "..", "apps", "api", "dist");
process.env.DATABASE_URL ??= "postgresql://probe:probe@127.0.0.1:5432/probe_only_no_connect";

const { usefulTopicName, isCoreTopic, validateTopicRows } = require(path.join(apiDist, "topics", "topic-extractor.js"));
const { env } = require(path.join(apiDist, "config", "env.js"));
const shared = require(path.join(here, "..", "packages", "shared", "dist", "index.js"));

let pass = 0;
let fail = 0;
const ok = (id, extra = "") => { console.log(`PASS  ${id}${extra ? "  " + extra : ""}`); pass++; };
const no = (id, why) => { console.log(`FAIL  ${id}\n      ${why}`); fail++; };
const eq = (id, got, want) => (String(got) === String(want) ? ok(id, `=${got}`) : no(id, `期望 ${want}，实测 ${got}`));
const truthy = (id, got, why) => (got ? ok(id) : no(id, why));

// ---- K3-01 名字可用性 ----
for (const good of ["无人机", "目标识别", "多光谱相机", "RGMII 接口", "RK3588", "YOLOv8n 检测", "3.5T 算力"]) {
  truthy(`K3-01a 接受「${good}」`, usefulTopicName(good), "应判为可用话题名");
}
for (const bad of ["一个", "一种", "关于无人机的问题", "3.5", "2 台", "", "的", "内容", "概述", "x"]) {
  eq(`K3-01b 拒绝「${bad || "(空)"}」`, usefulTopicName(bad), false);
}
eq("K3-01c 归一后长度上限 40", usefulTopicName("超".repeat(41)), false);
// 层级名本身是合法构成词：知识层 GENERIC_NAMES 把「需求/方案/参数」当泛词，本层不能照抄。
truthy("K3-01d 层级词不被误杀", usefulTopicName("需求") && usefulTopicName("方案") && usefulTopicName("参数"), "需求/方案/参数 应可用");

// ---- K3-02 核心判据只认证据 ----
const page = { title: "无人机目标识别方案", headings: ["多光谱相机选型", "算力预算"] };
eq("K3-02a 命中 3 块即核心", isCoreTopic({ normalizedName: "目标识别", chunkIds: ["1", "2", "3"] }, page, 3), true);
eq("K3-02b 标题命中即核心", isCoreTopic({ normalizedName: "无人机", chunkIds: ["1"] }, page, 3), true);
eq("K3-02c 小节标题命中即核心", isCoreTopic({ normalizedName: "多光谱相机", chunkIds: ["1"] }, page, 3), true);
eq("K3-02d 单块且未命中标题则非核心", isCoreTopic({ normalizedName: "isp 流水线", chunkIds: ["1"] }, page, 3), false);
truthy("K3-02e 模型自报 core 不参与判据", isCoreTopic.length === 3, "签名应为 (topic, page, minChunks)");

// ---- K3-03 逐行放宽 ----
const chunks = ["c1", "c2", "c3", "c4", "c5", "c6"].map((id) => ({ id, ordinal: 1, title: "T", headingPath: "H", text: "x", tokenCount: 10, anchor: {} }));
const rows = (topics) => validateTopicRows({ topics }, chunks, page.title, page.headings);
const one = (name, level, chunkIds, extra = {}) => ({ name, level, chunkIds, definition: "d", aliases: [], ...extra });

eq("K3-03a 合法行收下", rows([one("无人机", "方案", ["c1", "c2", "c3"])]).length, 1);
eq("K3-03b 裸数组也收下", validateTopicRows([one("无人机", "方案", ["c1"])], chunks, page.title, page.headings).length, 1);
eq("K3-03c 未知层级丢弃", rows([one("无人机", "概念", ["c1"])]).length, 0);
eq("K3-03d 编造 chunkId 丢弃", rows([one("无人机", "方案", ["zz"])]).length, 0);
{
  const t = rows([one("无人机", "方案", ["c1", "zz", "c2"])])[0];
  eq("K3-03f 指针只剩真实块", t && t.chunkIds.join(","), "c1,c2");
}
eq("K3-03g 归一名相同去重", rows([one("无人机", "方案", ["c1"]), one("无人机 ", "方案", ["c2"])]).length, 1);
eq("K3-03h 非 JSON schema 抛错", (() => { try { rows({ foo: 1 }); return "no-throw"; } catch { return "throw"; } })(), "throw");
eq("K3-03i core 由证据判定", rows([one("isp 流水线", "实现", ["c1"], { core: true })])[0].core, false);
eq("K3-03j 别名归一并剔同名", rows([one("无人机", "方案", ["c1"], { aliases: ["UAV", "无人机", "  "] })])[0].aliases.join(","), "uav");

// ---- K3-04 上限裁剪按核心/证据，不按输出顺序 ----
const many = [
  one("泛词甲", "方案", ["c1"]),
  one("泛词乙", "实现", ["c2"]),
  one("无人机", "方案", ["c1", "c2", "c3"]),
  one("目标识别", "需求", ["c1", "c2", "c3", "c4"]),
  one("多光谱相机", "器件", ["c1"]),
  one("算力预算", "参数", ["c2", "c3"]),
];
const kept = rows(many);
eq("K3-04a 裁到 maxPerDoc", kept.length, env.topics.maxPerDoc);
eq("K3-04b 核心话题全部保留", kept.filter((t) => t.core).length, 4);
eq("K3-04c 保留的是证据最足的前几名", kept.map((t) => t.name).join(","), "目标识别,无人机,算力预算,多光谱相机");
truthy("K3-04d 上限默认值 4/6", env.topics.maxPerDoc === 4 && env.topics.hardCap === 6, `实测 ${env.topics.maxPerDoc}/${env.topics.hardCap}`);

// ---- K3-05 常量与共享层一致 ----
eq("K3-05a 队列名", shared.TOPICS_QUEUE, "kh-topics");
eq("K3-05b 五档层级", shared.TOPIC_LEVELS.join("|"), "需求|方案|实现|器件|参数");
eq("K3-05c 三类边", shared.TOPIC_EDGE_KINDS.join("|"), "cooccur|normalized|link");
eq("K3-05d 层级校验与共享层同源", Number(rows([one("无人机", "器件", ["c1"])]).length === 1 && rows([one("无人机", "型号", ["c1"])]).length === 0), 1);
truthy("K3-05e 合并阈值/文档下限默认值", env.topics.mergeCos === 0.9 && env.topics.normalizedMinDocs === 2, `cos=${env.topics.mergeCos} docs=${env.topics.normalizedMinDocs}`);

console.log(`\n合计 PASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
