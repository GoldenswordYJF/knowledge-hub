import type { RagChunk } from "../search/search.service";

export const NO_ANSWER_TEXT = "知识库中未找到相关内容";
export const CITATION_LIMIT = 5;
export const CONTEXT_BUDGET_TOKENS = 8000;

/** 中英混排保守估算：约 1.5 字符/token（宁可少塞，不超上下文）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}

export type BuiltContext = { text: string; chunks: RagChunk[] };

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