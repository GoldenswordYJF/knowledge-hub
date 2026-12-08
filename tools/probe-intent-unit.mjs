#!/usr/bin/env node
// 词表意图解析单元探针：直接跑编译产物 dist/search/intent.js，不需要起服务。
// 运行（WSL 内）：node /mnt/d/Projects/Homework/knowledge-hub/tools/probe-intent-unit.mjs
// 时间基准固定为 NOW（周日），保证"今天/上周/本月"这类相对窗口可断言。
import { parseIntent, shouldApplyFilters } from "../apps/api/dist/search/intent.js";

const NOW = new Date(2026, 10, 22, 14, 30, 0); // 2026-11-22 周日 14:30（进程本地时区）

/** 本地日历日渲染，避免 UTC ISO 把 CST 零点显示成前一天。 */
function day(d) {
  if (d === undefined) return undefined;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

let pass = 0;
let fail = 0;

function check(desc, q, want) {
  const gotRaw = parseIntent(q, NOW);
  const got = {
    query: gotRaw.query,
    kinds: gotRaw.kinds.join(","),
    types: gotRaw.types.join(","),
    since: day(gotRaw.since),
    until: day(gotRaw.until),
    applied: shouldApplyFilters(q, gotRaw),
  };
  const bad = Object.entries(want).find(([k, v]) => got[k] !== v);
  if (bad) {
    console.log(`FAIL  ${desc}\n      期望 ${bad[0]}=${JSON.stringify(bad[1])}，实际 ${JSON.stringify(got)}`);
    fail += 1;
  } else {
    console.log(`PASS  ${desc}`);
    pass += 1;
  }
}

// —— 不该被条件影响的原行为 ——
check("纯关键词不受影响", "中等负载", { query: "中等负载", kinds: "", since: undefined, applied: false });
check("按名找文件不受影响", "帮我找一下文件名里带 中等负载 的那个文件", {
  query: "文件名里带 中等负载 那个文件", kinds: "", applied: false,
});
check("内容问题不加条件", "机器视觉指南里提到了哪些产品", {
  query: "机器视觉指南里提到 产品", kinds: "", applied: false,
});
check("泛义文档词不映射类别", "这份文档的结论是什么", { query: "这份文档 结论是", kinds: "", applied: false });
check("内容问题带类别词也不筛", "昨天的水库大坝 pptx 讲了什么", { kinds: "ppt", applied: false });

// —— 找文件语义 → 条件生效 ——
check("图片+今天=纯浏览", "看一下今天上传的图片", {
  query: "", kinds: "image", since: "2026-11-22", until: "2026-11-23", applied: true,
});
check("PDF+最近", "最近上传的PDF有哪些", { query: "", kinds: "pdf", applied: true });
check("表格+上周", "上周的表格文件", {
  query: "", kinds: "sheet", since: "2026-11-09", until: "2026-11-16", applied: true,
});
check("过去N天（从今天往前推 N 天，含今天共 N+1 日）", "过去3天的截图", {
  query: "", kinds: "image", since: "2026-11-19", until: "2026-11-23", applied: true,
});
check("近N天（含今天共 N 天，口径与过去N天不同）", "最近3天的截图", {
  query: "", kinds: "image", since: "2026-11-20", until: "2026-11-23", applied: true,
});
check("年份条件", "2025年的水库大坝监测数据", {
  query: "水库大坝监测数据", since: "2025-01-01", until: "2026-01-01", applied: true,
});
check("本月+笔记（本月＝整月，右开）", "本月新建的笔记", {
  query: "新建", types: "note", since: "2026-11-01", until: "2026-12-01", applied: true,
});
check("不带数字的最近＝7天", "最近上传的图片", {
  query: "", kinds: "image", since: "2026-11-15", until: "2026-11-23", applied: true,
});
check("半年＝回滚 6 个自然月", "半年内的图片有哪些", {
  query: "", kinds: "image", since: "2026-05-22", until: "2026-11-23", applied: true,
});
check("某月某日＝单日", "找一下11月20号那份TRM手册", {
  query: "那份TRM手册", since: "2026-11-20", until: "2026-11-21", applied: true,
});
check("中文月序＝整月", "今年三月的客户访谈笔记", {
  query: "客户访谈", types: "note", since: "2026-03-01", until: "2026-04-01", applied: true,
});
check("数字月＋去年前缀", "去年12月的月报", {
  query: "月报", since: "2025-12-01", until: "2026-01-01", applied: true,
});
check("季度（中文序数）", "第三季度的验收报告", {
  query: "验收报告", since: "2026-07-01", until: "2026-10-01", applied: true,
});
check("Qn 写法＋年份前缀", "2025年Q2的销量表格", {
  kinds: "sheet", since: "2025-04-01", until: "2025-07-01", applied: true,
});
check("上半年＝前六个整月", "今年上半年新增的笔记", {
  since: "2026-01-01", until: "2026-07-01", applied: true,
});
check("下半年＝后六个整月", "下半年的巡检照片", {
  kinds: "image", since: "2026-07-01", until: "2027-01-01", applied: true,
});
check("月份区间右开到次月初", "3月到5月的合同", {
  since: "2026-03-01", until: "2026-06-01", applied: true,
});
check("日期区间含末日", "11月20日到11月22号的巡检照片", {
  kinds: "image", since: "2026-11-20", until: "2026-11-23", applied: true,
});
check("季度作正文语义不筛（内容问题）", "第三季度的营收是多少", { applied: false });
check("四季豆不是 Q4", "四季豆的做法", { since: undefined, applied: false });
check("上月与本月区分", "上个月的会议纪要", {
  query: "会议纪要", since: "2026-10-01", until: "2026-11-01", applied: true,
});
check("CSV 归表格", "导入的csv数据在哪", { query: "数据在哪", kinds: "sheet", applied: true });
check("PPT 类别", "演示文稿 pptx 有哪些", { query: "", kinds: "ppt", applied: true });
check("图片内容追问仍带条件", "今天上传的图片里有什么文字", {
  kinds: "image", since: "2026-11-22", applied: true,
});
check("会议录音归音频", "上周的会议录音", {
  query: "", kinds: "audio", since: "2026-11-09", until: "2026-11-16", applied: true,
});
check("光说语音不算音频类别", "语音活动检测的原理", { query: "语音活动检测 原理", kinds: "", applied: false });

// —— 时间词出现在内容问题里时，条件仍须被闸门挡住 ——
check("半年作频率词不筛（内容问题）", "半年检修一次的规程是什么", { applied: false });
check("半年度是名词不是时间窗", "半年度总结的模板在哪", { since: undefined, applied: false });
check("月份作正文编号不筛（内容问题）", "第三章 5月 的额定值是多少", { applied: false });

// —— 图字样的误判防护 ——
check("地图不误判为图片", "数字孪生的地图有哪些图层", { kinds: "", applied: false });
check("视图不误判为图片", "系统视图的配置方法", { kinds: "", applied: false });
check("图标不误判为图片", "工具栏图标不显示", { query: "工具栏图标不显示", kinds: "", applied: false });

console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail ? 1 : 0);
