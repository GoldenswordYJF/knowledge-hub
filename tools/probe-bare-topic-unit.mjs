// 裸关键词题判据单测（无模型、无库）：只有"没有问句的短主题词"才允许走综述补生成。
// 运行：node tools/probe-bare-topic-unit.mjs（需先构建 API，判据读 dist）
import assert from "node:assert/strict";
import { isBareTopicQuery } from "../apps/api/dist/ai/retrieval-query.js";
import { isRefusalOnly, isRefusalPending } from "../apps/api/dist/ai/context.js";

const cases = [
  // 判真：手机简洁模式里最常见的输入
  ["裸型号", "DP83867", true],
  ["裸主题词", "无人机", true],
  ["裸短词", "李群", true],
  ["裸中文主题", "反无人机", true],
  ["裸文件名式", "无人机需求沟通", true],
  ["带空格归一", "  无人   机  ", true],
  // 判假：有问句的走原问答路，一行都不许改道
  ["疑问词-什么", "李群是什么", false],
  ["疑问词-哪些", "有哪些无人机型号", false],
  ["疑问词-怎么", "反无人机监测的时延怎么降的", false],
  ["疑问词-需不需要", "DP83867 改造方案需不需要改板子", false],
  ["问号", "无人机?", false],
  ["长句", "关于无人机监测与识别的现有技术问题综述", false],
  // 判假：追问不是新关键词
  ["追问-继续", "继续", false],
  ["追问-详细", "详细", false],
  ["追问-还有吗", "还有吗", false],
  // 判假：空输入
  ["空", "   ", false],
];

let pass = 0;
for (const [name, message, expected] of cases) {
  assert.equal(isBareTopicQuery(message), expected, `${name}: ${JSON.stringify(message)} 期望 ${expected}`);
  console.log(`PASS  ${name}`);
  pass += 1;
}

// 拒答缓冲判据：扣住的那段只在"通篇就是一句未找到"时才继续扣，真答案第一句就得放行。
const refusalCases = [
  ["固定话术", "知识库中未找到相关内容", true],
  ["固定话术-半句", "知识库中未", true],
  ["改写-资料中", "资料中未找到相关内容", true],
  ["改写-无主语", "未找到相关内容", true],
  // 27B 实测会把拒答写成带尾句号的整句（手机「图像」「ISP」两题），旧判据认不出⇒综述不触发、白跑引用校验重试
  ["固定话术-带句号", "知识库中未找到相关内容。", true],
  ["改写-带句号", "资料中未找到相关内容。", true],
  ["改写-引号整句", "资料中未找到与“图像”直接相关的内容。", true],
  ["改写-英文实体", '资料中未找到与"ISP"直接相关的内容。', true],
  ["改写-文档开头", "文档中未提及，未找到相关条目。", false],
  ["空正文-不算拒答", "", false], // 空串交给缓冲判据扣住（见下方 pendingCases「空缓冲」），别当成整句拒答
  ["真答案", "李群是将群与光滑流形结合的对象 [c1]。", false],
  ["答案后接未找到", "无人机需求如下 [c1]。知识库中未找到更多内容。", false],
  ["含换行的多段", "资料中未找到相关内容\n知识库中未找到相关内容", false],
];
for (const [name, text, expected] of refusalCases) {
  assert.equal(isRefusalOnly(text), expected, `${name}: ${JSON.stringify(text)} 期望 ${expected}`);
  console.log(`PASS  拒答判据-${name}`);
  pass += 1;
}

// 流式"继续扣住吗"判据：拒答是逐 token 吐的，前半句也要能认出来，否则拒答会漏屏（实测 kvertus 就漏了）。
const pendingCases = [
  ["空缓冲", "", true],
  ["改写句的前半", "资料中", true],
  ["改写的半句", "资料中未", true],
  ["整句改写", "资料中未找到相关内容", true],
  ["两句拒答连发", "知识库中未找到相关内容资料中未找到相关内容", true],
  ["定论-固定话术", "知识库中未找到相关内容", true],
  ["答案未超窗", "李群是光滑流形", true],
  ["答案超窗", "李群是将群与光滑流形融于一体的对象", false],
  ["答案带句读", "李群是光滑流形。", false],
  ["拒答后另有内容", "资料中未找到相关内容，建议换个关键词。", false],
  ["答案先出句读", "无人机主要有侦察与打击两类。", false],
  // 手机实测：带尾句号的整句拒答在流式末尾也必须判成"扣住"，否则会漏屏一行"未找到"
  ["整句带句号", "资料中未找到相关内容。", true],
  ["引号整句带句号", "资料中未找到与“图像”直接相关的内容。", true],
];
for (const [name, text, expected] of pendingCases) {
  assert.equal(isRefusalPending(text), expected, `${name}: ${JSON.stringify(text)} 期望 ${expected}`);
  console.log(`PASS  缓冲判据-${name}`);
  pass += 1;
}

console.log(`\nPASS=${pass} FAIL=0`);
