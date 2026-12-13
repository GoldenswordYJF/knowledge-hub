import type { RagChunk } from "../search/search.service";

export const NO_ANSWER_TEXT = "知识库中未找到相关内容";
export const CITATION_LIMIT = 5;
export const CONTEXT_BUDGET_TOKENS = 8000;

/** 中英混排保守估算：约 1.5 字符/token（宁可少塞，不超上下文）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}

export type BuiltContext = { text: string; chunks: RagChunk[] };

/**
 * 模型表达"没找到"的说法不止固定话术一种（实测还会整句说"资料中未找到相关内容"），
 * 判据按"通篇就是一句未找到、没有句读之外的其它内容"来认，避免把真答案误吞进缓冲。
 * 句末标点是可选的：27B 常把拒答写成整句带「。」（手机实测「资料中未找到与“图像”直接相关的内容。」），
 * 旧写法要求整句无句读 ⇒ 这类带尾句号的拒答判不出来，综述不触发、还白跑一次「引用校验重试」，
 * 用户只看到两行"未找到"。另加两条防误吞：带 [cN] 的一律算答案；长度上限 40（拒答话术实测 10–20 字）。
 * 句中字读仍算"有其它内容"：「资料中未找到相关内容，建议换个关键词。」是带尾巴的答复，不算整句拒答。
 */
const REFUSAL_ONLY_RE = /^(?:资料|知识库|文中|文档)?[^。！？，,；;\n]*未找到[^。！？，,；;\n]*[。！？]?$/;
export function isRefusalOnly(text: string): boolean {
  const t = text.trim();
  if (!t || /\[c\d/i.test(t) || t.length > 40) return false;
  return NO_ANSWER_TEXT.startsWith(t) || REFUSAL_ONLY_RE.test(t);
}

/**
 * 流式缓冲判"还要不要继续扣"：模型是逐 token 吐的，扣住的那段每来一块都要重新判。
 * 出现句读或"未找到"就按整句定论；否则只在 12 字以内留可能性——
 * 实测拒答要么是"知识库中未找到相关内容"要么是"资料中未找到相关内容"（10–11 字整句），
 * 而真答案超过 12 字还没出现句读/未找到的情况基本没有，超了就补发，不让用户干等。
 */
export function isRefusalPending(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/[。！？\n]/.test(t) || t.includes("未找到")) return isRefusalOnly(t);
  return t.length <= 12;
}

/** 关键词综述指令：只在"有资料却答成未找到"时补一次生成，正常问句走不到这里。 */
export function topicDigestInstruction(question: string): string {
  return [
    `用户只给了关键词「${question}」，没有具体问句。`,
    `请只依据资料，用要点列出资料中与「${question}」直接相关的内容（最多 5 条，每条一句话，各条后标注 [cN]）。`,
    "不要复述资料原句，不要合并成一段。",
    `资料里确实没有相关内容时，只回答“${NO_ANSWER_TEXT}”。`,
  ].join("");
}

export function buildContext(
  chunks: RagChunk[],
  budgetTokens = CONTEXT_BUDGET_TOKENS,
): BuiltContext {
  const used: RagChunk[] = [];
  const parts: string[] = [];
  let tokens = 0;
  for (const chunk of chunks) {
    const header = `[c${used.length + 1}] 文档《${chunk.title}》${anchorLabel(chunk)}\n`;
    const remain = budgetTokens - tokens - estimateTokens(header);
    if (remain < 50) break;
    const body = truncateByTokens(chunk.text.trim(), remain);
    parts.push(header + body);
    used.push(chunk);
    tokens += estimateTokens(header + body);
  }
  return { text: parts.join("\n\n"), chunks: used };
}

/** 回答中的 [cN] → 去重、保序、截断到引用上限。 */
export function extractCitationNumbers(answer: string): number[] {
  const seen = new Set<number>();
  for (const m of answer.matchAll(/\[c(\d+)\]/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b).slice(0, CITATION_LIMIT);
}

function anchorLabel(chunk: RagChunk): string {
  const anchor = chunk.anchor;
  if (anchor && typeof anchor === "object" && "pageNo" in anchor) {
    const pageNo = (anchor as { pageNo?: unknown }).pageNo;
    if (typeof pageNo === "number") return ` 第${pageNo}页`;
  }
  return ` 第${chunk.ordinal + 1}块`;
}

function truncateByTokens(text: string, tokens: number): string {
  const maxChars = Math.floor(tokens * 1.5);
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}