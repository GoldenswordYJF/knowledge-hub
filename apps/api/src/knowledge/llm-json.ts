import type { ChatMessage } from "../ai/chat-client";

export interface JsonCompletionResult {
  data: unknown;
  usage: { inputTokens?: number; outputTokens?: number };
  /** finish_reason=length 时按已闭合前缀抢救出来的部分结果（调用方仍需自行校验元素）。 */
  partial?: boolean;
}

/**
 * 模型把 max_tokens 用尽且前缀也无法闭合出任何可用 JSON。
 * 单独设类型：这类页面「再抽也抽不出来」，调用方应跳过而不是让整轮发布失败。
 */
export class KnowledgeTruncationError extends Error {}

/**
 * 从未闭合的 JSON 文本里切出最后一个可闭合的位置并补齐括号。
 * 只在候选点（数组元素边界 / 对象闭合处）尝试，避免把半截字符串或裸数字带进解析。
 */
export function salvageJsonPrefix(value: string): unknown | null {
  const start = value.search(/[[{]/);
  if (start < 0) return null;
  const body = value.slice(start);
  const stack: string[] = [];
  const cuts: Array<{ pos: number; closers: string }> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      stack.pop();
      cuts.push({ pos: i + 1, closers: stack.map((open) => (open === "{" ? "}" : "]")).reverse().join("") });
    } else if (ch === "," && stack[stack.length - 1] === "[") {
      // 只在数组元素边界切；对象内部的逗号会切出「只剩一个字段」的伪元素。
      cuts.push({ pos: i, closers: stack.map((open) => (open === "{" ? "}" : "]")).reverse().join("") });
    }
  }
  for (let k = cuts.length - 1; k >= 0 && cuts.length - k <= 64; k--) {
    const cut = cuts[k]!;
    try {
      const parsed = JSON.parse(body.slice(0, cut.pos) + cut.closers) as unknown;
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // 继续往前找一个能闭合的切点
    }
  }
  return null;
}

export async function jsonCompletion(opts: {
  url: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  timeoutMs?: number;
  reasoningEffort?: string;
  /** false 时下发 chat_template_kwargs.enable_thinking=false；思考型模型的推理 token 会吃满 max_tokens 导致正文为空。 */
  enableThinking?: boolean;
  temperature?: number;
  frequencyPenalty?: number;
  salvageOnLength?: boolean;
  signal?: AbortSignal;
}): Promise<JsonCompletionResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 180_000);
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) ctrl.abort();
  try {
    const res = await fetch(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        stream: false,
        temperature: opts.temperature ?? 0,
        max_tokens: opts.maxTokens,
        ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
        ...(opts.enableThinking === undefined ? {} : { chat_template_kwargs: { enable_thinking: opts.enableThinking } }),
        ...(typeof opts.frequencyPenalty === "number" ? { frequency_penalty: opts.frequencyPenalty } : {}),
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`knowledge chat HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as {
      choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = json.choices?.[0];
    const rawContent = choice?.message?.content;
    if (typeof rawContent !== "string" || !rawContent.trim()) {
      throw new Error(`knowledge chat finish_reason=${choice?.finish_reason ?? "missing"}, empty content`);
    }
    let content = rawContent.trim();
    const fence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(content);
    if (fence?.[1]) content = fence[1].trim();
    let data: unknown;
    let partial = false;
    try {
      data = JSON.parse(content);
    } catch {
      // 贪心解码常在 max_tokens 处截断：先抢救已闭合前缀，把「全失败」变成「部分成功」。
      const salvaged = choice?.finish_reason === "length" && opts.salvageOnLength !== false ? salvageJsonPrefix(content) : null;
      if (!salvaged) {
        throw choice?.finish_reason === "length"
          ? new KnowledgeTruncationError("knowledge chat finish_reason=length, invalid JSON")
          : new Error(`knowledge chat finish_reason=${choice?.finish_reason ?? "missing"}, invalid JSON`);
      }
      data = salvaged;
      partial = true;
    }
    if (!partial && choice?.finish_reason !== "stop") {
      const salvaged = choice?.finish_reason === "length" && opts.salvageOnLength !== false ? salvageJsonPrefix(content) : null;
      if (salvaged) {
        data = salvaged;
        partial = true;
      } else if (choice?.finish_reason === "length") {
        throw new KnowledgeTruncationError("knowledge chat finish_reason=length");
      } else {
        throw new Error(`knowledge chat finish_reason=${choice?.finish_reason ?? "missing"}`);
      }
    }
    return {
      data,
      ...(partial ? { partial: true } : {}),
      usage: {
        ...(typeof json.usage?.prompt_tokens === "number" ? { inputTokens: json.usage.prompt_tokens } : {}),
        ...(typeof json.usage?.completion_tokens === "number" ? { outputTokens: json.usage.completion_tokens } : {}),
      },
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
