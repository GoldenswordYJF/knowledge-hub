import { BadRequestException } from "@nestjs/common";

/**
 * 「自然语言 → 结构化过滤条件」的词表实现：纯函数、无依赖、无网络。
 * 后续接入本地路由小模型时，模型只需产出同一个 Intent 结构（词表退为兜底路）。
 */

export const PAGE_KINDS = ["image", "pdf", "doc", "ppt", "sheet", "text", "audio"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

export type Intent = {
  /** 去掉时间/类别/虚词后的检索词；为空表示"只按条件浏览"。 */
  query: string;
  kinds: PageKind[];
  types: string[];
  since?: Date;
  until?: Date;
  /** 命中的时间说法，用于日志与降级文案。 */
  time?: string;
};

const DAY_MS = 86_400_000;

type Range = { since: Date; until: Date };

/** 时间说法表：先匹配到的为准，未列出的时间概念一律不猜。 */
const TIME_RULES: { label: string; re: RegExp; range: (now: Date, m: RegExpExecArray) => Range }[] = [
  {
    // "过去N天"按"从今天往前推 N 天"算，含今天共 N+1 个日历日；与下面的"近N天"口径不同，故排在它之前。
    label: "过去N天",
    re: /过去\s*(\d{1,3})\s*个?天/,
    range: (now, m) => ({ since: addDays(startOfDay(now), -Number(m[1])), until: nextDay(now) }),
  },
  {
    // "近N天/最近N天/N天内"含今天共 N 天。
    label: "近N天",
    re: /(?:最近|近)\s*(\d{1,3})\s*个?天|(?:\d{1,3})\s*天内/,
    range: (now, m) => {
      const n = Number(m[1] ?? m[0].replace(/[^0-9]/g, ""));
      return { since: addDays(startOfDay(now), -Math.max(n - 1, 0)), until: nextDay(now) };
    },
  },
  {
    // 必须排在"半年"之前，否则"上半年"会被下面的滚动"半年"规则吃掉。
    label: "上/下半年",
    re: /(?:(\d{4})\s*年\s*)?(今年|去年)?\s*(上|下)\s*半\s*年/,
    range: (now, m) => {
      const year = m[1] ? Number(m[1]) : m[2] === "去年" ? now.getFullYear() - 1 : now.getFullYear();
      const since = new Date(year, m[3] === "下" ? 6 : 0, 1);
      return { since, until: addMonths(since, 6) };
    },
  },
  {
    label: "半年",
    re: /(?:最近|近|过去)?\s*半\s*年(?![度报期])(?:之?内)?/,
    range: (now) => ({ since: addMonthsPreserveDay(now, -6), until: nextDay(now) }),
  },
  {
    // 不带天数的"最近/近期"：没有别的锚点时按 7 天算。必须排在"近N天"之后，否则"最近3天"会被它抢走。
    label: "近况",
    re: /最近|近期|这阵子|这段时间/,
    range: (now) => ({ since: addDays(startOfDay(now), -7), until: nextDay(now) }),
  },
  { label: "今天", re: /今天|今日/, range: (now) => ({ since: startOfDay(now), until: nextDay(now) }) },
  { label: "昨天", re: /昨天|昨日/, range: (now) => ({ since: addDays(startOfDay(now), -1), until: startOfDay(now) }) },
  { label: "前天", re: /前天/, range: (now) => ({ since: addDays(startOfDay(now), -2), until: addDays(startOfDay(now), -1) }) },
  { label: "本周", re: /本周|这周|这个?星期/, range: (now) => ({ since: startOfWeek(now), until: addDays(startOfWeek(now), 7) }) },
  { label: "上周", re: /上(?:个)?星期|上周/, range: (now) => ({ since: addDays(startOfWeek(now), -7), until: startOfWeek(now) }) },
  { label: "本月", re: /本月|当月|这个?月/, range: (now) => ({ since: startOfMonth(now), until: addMonths(startOfMonth(now), 1) }) },
  { label: "上个月", re: /上(?:个)?月/, range: (now) => ({ since: addMonths(startOfMonth(now), -1), until: startOfMonth(now) }) },
  {
    // 区间写法必须排在"某月某日/某月"之前，否则"11月20日到11月25日"会被当成单日。
    label: "日期区间",
    re: /((?:1[0-2]|0?[1-9]))\s*月\s*((?:3[01]|[12]\d|0?[1-9]))\s*[日号]\s*(?:到|至|[-~—])\s*(?:(1[0-2]|0?[1-9])\s*月)?\s*(3[01]|[12]\d|0?[1-9])\s*[日号]/,
    range: (now, m) => {
      const since = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]));
      const toMonth = m[3] ? Number(m[3]) : Number(m[1]);
      const until = addDays(new Date(now.getFullYear(), toMonth - 1, Number(m[4])), 1);
      return { since, until: until > since ? until : addDays(since, 1) };
    },
  },
  {
    label: "月份区间",
    re: /((?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九]))\s*月\s*(?:到|至|[-~—])\s*(?:(\d{4})\s*年\s*)?((?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九]))\s*月/,
    range: (now, m) => {
      const since = new Date(now.getFullYear(), cnMonth(m[1]) - 1, 1);
      const year = m[2] ? Number(m[2]) : since.getFullYear();
      const until = addMonths(new Date(year, cnMonth(m[3]) - 1, 1), 1);
      return { since, until: until > since ? until : addMonths(since, 1) };
    },
  },
  {
    label: "本季度/上季度",
    re: /(本|上)\s*(?:个)?季度/,
    range: (now, m) => {
      const q = Math.floor(now.getMonth() / 3) + 1;
      const [y, qi] = m[1] === "上" ? (q === 1 ? [now.getFullYear() - 1, 4] : [now.getFullYear(), q - 1]) : [now.getFullYear(), q];
      const since = new Date(y, (qi - 1) * 3, 1);
      return { since, until: addMonths(since, 3) };
    },
  },
  {
    // "（2025年｜今年｜去年）第N季度"、"N季度"、"QN"。不接受裸"第N季"，否则"四季豆"这类词会被判成 Q4。
    label: "季度",
    re: /(?:(\d{4})\s*年\s*)?(今年|去年|本)?\s*(?:第\s*)?([一二三四1-4])\s*个?\s*季度(?!假)|(?:(\d{4})\s*年\s*)?(今年|去年|本)?\s*[Qq]\s*([1-4])/,
    range: (now, m) => {
      const y4 = m[1] ?? m[4];
      const word = m[2] ?? m[5];
      const qn = m[3] ?? m[6];
      const year = y4 ? Number(y4) : word === "去年" ? now.getFullYear() - 1 : now.getFullYear();
      const since = new Date(year, (cnMonth(qn) - 1) * 3, 1);
      return { since, until: addMonths(since, 3) };
    },
  },
  {
    label: "某月某日",
    re: /((?:1[0-2]|0?[1-9]))\s*月\s*((?:3[01]|[12]\d|0?[1-9]))\s*[日号]/,
    range: (now, m) => {
      const since = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]));
      return { since, until: addDays(since, 1) };
    },
  },
  {
    // 月份（可带"2025年/今年/去年"前缀）＝整月。排在"本月/上个月"之后、"今年"之前：
    // "今年三月"要由本条整体消费，否则会被后面的"今年"规则截成"今年＋三月"两个条件。
    label: "某月",
    re: /(?:(\d{4})\s*年\s*)?(今年|去年)?\s*((?:1[0-2]|0?[1-9]|十[一二]?|[一二三四五六七八九]))\s*月/,
    range: (now, m) => {
      const year = m[1] ? Number(m[1]) : m[2] === "去年" ? now.getFullYear() - 1 : now.getFullYear();
      const since = new Date(year, cnMonth(m[3]) - 1, 1);
      return { since, until: addMonths(since, 1) };
    },
  },
  { label: "今年", re: /今年|本年度/, range: (now) => ({ since: startOfYear(now), until: addYears(startOfYear(now), 1) }) },
  { label: "去年", re: /去年|上年度/, range: (now) => ({ since: addYears(startOfYear(now), -1), until: startOfYear(now) }) },
  {
    label: "某年",
    re: /(19|20)\d{2}\s*年/,
    range: (_now, m) => {
      const y = Number(m[0].replace(/[^0-9]/g, ""));
      return { since: new Date(y, 0, 1), until: new Date(y + 1, 0, 1) };
    },
  },
];


/** 类别说法 → kind。"文档"过于泛义（常指任何文件），故意不映射为 doc。 */
const KIND_RULES: { kind: PageKind; re: RegExp }[] = [
  { kind: "image", re: /图片|照片|截图|相片|图像|动图|(?<![地视意插格蓝制拓路框略动拼透阅])图(?![标谱层例案钉书])/ },
  { kind: "pdf", re: /pdf/gi },
  { kind: "ppt", re: /pptx?|幻灯片|演示文稿/gi },
  { kind: "sheet", re: /excel|电子表格|表格|csv/gi },
  { kind: "doc", re: /word|docx?/gi },
  { kind: "text", re: /txt|纯文本|文本|markdown/gi },
  // 只说"录音/音频文件"才算类别；光"语音"常是正文词（如语音活动检测），故意不映射。
  { kind: "audio", re: /录音|音频文件|语音文件|通话录音|会议录音|播客|录音文件/gi },
];

/** 页面类型说法（与 pages.type 对齐；note/webclip 无对象，不参与 kind）。 */
const TYPE_RULES: { type: string; re: RegExp }[] = [
  { type: "note", re: /笔记|备忘录/ },
  { type: "webclip", re: /网页|剪藏/ },
];

/** 动作词与虚词：从残留问句里去掉，避免污染关键词与文件名匹配。 */
const FILLER_RE =
  /看一下|看看|查一下|查找|找一下|找找|帮我找|帮我|找出|列出|有哪些|有什么|哪些|什么|上传|下载|导入|存进|归档|一下|最近|最新|刚刚|请|我|你|的|了|吗|呢|吧|与|和|及|传(?![输参令单统])|[，,。.、？?！!；;~]/g;

/** 只剩这类泛指名词时，等同于"没有检索词"，转为纯条件浏览。 */
const LEFTOVER_RE = /^(?:文件|资料|文档|东西|内容|记录|条目|这个|那个|这些|那些)+$/;

export function parseIntent(raw: string, now = new Date()): Intent {
  let rest = raw;
  const kinds: PageKind[] = [];
  const types: string[] = [];
  let range: Range | undefined;
  let time: string | undefined;

  for (const rule of TIME_RULES) {
    const m = rule.re.exec(rest);
    if (!m) continue;
    range = rule.range(now, m);
    time = rule.label;
    rest = rest.replace(new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`), " ");
    break;
  }

  for (const rule of KIND_RULES) {
    if (!rule.re.test(rest)) continue;
    kinds.push(rule.kind);
    rest = rest.replace(new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`), " ");
  }
  for (const rule of TYPE_RULES) {
    if (!rule.re.test(rest)) continue;
    types.push(rule.type);
    rest = rest.replace(new RegExp(rule.re.source, "g"), " ");
  }
  rest = rest.replace(FILLER_RE, " ");
  const residual = rest.replace(/\s+/g, " ").trim();

  return {
    query: LEFTOVER_RE.test(residual) ? "" : residual,
    kinds: [...new Set(kinds)],
    types: [...new Set(types)],
    ...(range ? { since: range.since, until: range.until } : {}),
    ...(time ? { time } : {}),
  };
}

export function hasIntentFilters(i: Intent): boolean {
  return i.kinds.length > 0 || i.types.length > 0 || i.since !== undefined;
}

/**
 * 明确的"列出/找文件"说法。
 */
const LIST_RE =
  /找|查|列出|列举|有哪些|有什么|看看|看下|上传|下载|导入|存进|归档|整理|给我|显示|展示|最新|最近|清单/;

/** 求解释、求答案的问法：这类问句不能被条件筛掉（条件只该用于"找文件"）。 */
const QUESTION_RE =
  /什么|多少|怎么|怎样|如何|为什么|为何|是不是|能否|可不可以|区别|意思|方法|步骤|哪些|哪本|哪份|哪个|讲了|说到|提到|介绍|解释/;

/** 条件是否应当生效：只剩浏览语义、或明确是找文件；内容问题一律不加条件。 */
export function shouldApplyFilters(raw: string, i: Intent): boolean {
  if (!hasIntentFilters(i)) return false;
  if (i.query === "") return true;
  return LIST_RE.test(raw) || !QUESTION_RE.test(raw);
}

/** /search 的 since/until 入参：接受 YYYY-MM-DD 或 ISO 时间，左闭右开。 */
export function parseTimeParam(name: string, v: string): Date {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const d = day ? new Date(`${v}T00:00:00`) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${name} 时间格式不正确`);
  return d;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function nextDay(d: Date): Date {
  return new Date(startOfDay(d).getTime() + DAY_MS);
}
function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * DAY_MS);
}
function startOfWeek(d: Date): Date {
  return addDays(startOfDay(d), -((startOfDay(d).getDay() + 6) % 7));
}
function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}
function addMonths(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth() + n, 1);
}
/** 与 addMonths 不同：保留"日"，用于"半年内"这种以今天为锚的滚动窗口。 */
function addMonthsPreserveDay(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth() + n, d.getDate(), d.getHours(), d.getMinutes());
}
/** 中文或数字月份 → 1..12。 */
function cnMonth(s: string | undefined): number {
  if (!s) return 1;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === "十") return 10;
  if (s.startsWith("十")) return 10 + "一二三四五六七八九".indexOf(s.slice(1)) + 1;
  return "一二三四五六七八九".indexOf(s) + 1;
}
function startOfYear(d: Date): Date {
  return new Date(d.getFullYear(), 0, 1);
}
function addYears(d: Date, n: number): Date {
  return new Date(d.getFullYear() + n, 0, 1);
}
