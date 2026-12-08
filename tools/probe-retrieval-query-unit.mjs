import assert from "node:assert/strict";
import { buildRetrievalQuery } from "../apps/api/dist/ai/retrieval-query.js";

const cases = [
  ["首轮主题继承", "有哪些特性", [{ role: "user", content: "zynq7000是什么" }, { role: "assistant", content: "Zynq-7000 是 AP SoC" }], "zynq7000是什么 有哪些特性"],
  ["多轮锚点", "怎么配置", [{ role: "user", content: "zynq7000是什么" }, { role: "assistant", content: "Zynq-7000 是 AP SoC" }, { role: "user", content: "有哪些特性" }, { role: "assistant", content: "特性包括……" }], "zynq7000是什么 怎么配置"],
  ["明确指代", "它有哪些特性", [{ role: "user", content: "zynq7000是什么" }], "zynq7000是什么 它有哪些特性"],
  ["独立新型号", "如何使用Zynq7000", [{ role: "user", content: "DP83867是什么" }], "如何使用Zynq7000"],
  ["独立PDF问题", "PDF是什么", [{ role: "user", content: "ug585是什么" }], "PDF是什么"],
  ["其它方案不误继承", "其它方案有哪些", [{ role: "user", content: "DP83867是什么" }], "其它方案有哪些"],
  ["完整主题不继承", "详细介绍一下GPIO", [{ role: "user", content: "Zynq7000是什么" }], "详细介绍一下GPIO"],
  ["无历史", "火星咖啡配方", [], "火星咖啡配方"],
  ["忽略助手内容", "有哪些特性", [{ role: "assistant", content: "zynq7000是什么" }], "有哪些特性"],
];

let pass = 0;
for (const [name, message, prior, expected] of cases) {
  assert.equal(buildRetrievalQuery(message, prior), expected, name);
  console.log(`PASS  ${name}`);
  pass += 1;
}
const longAnchor = "主题".repeat(300);
const bounded = buildRetrievalQuery("有哪些特性", [{ role: "user", content: longAnchor }]);
assert.ok(bounded.length <= 250);
console.log("PASS  历史锚点长度受限");
pass += 1;
console.log(`\nPASS=${pass} FAIL=0`);
