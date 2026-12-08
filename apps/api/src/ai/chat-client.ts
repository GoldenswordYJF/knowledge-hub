export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ChatUsage = { inputTokens?: number; outputTokens?: number };

export type StreamResult = { text: string; usage: ChatUsage; truncated: boolean };

export class ChatStreamError extends Error {
  constructor(
    message: string,
    readonly kind: "http" | "timeout" | "network",
    /** 上游 HTTP 状态，仅 kind==="http" 有值；429 要单独渲染成限流而不是笼统失败。 */
    readonly status?: number,
  ) {
    super(message);
    this.name = "ChatStreamError";
  }
}

/**
 * 调用 OpenAI 兼容 /chat/completions（stream=true），逐段回调正文。
 * firstTokenMs 覆盖"连接 + 首 token"，hardMs 为整次生成硬超时（设计 3.3.12）。
 * 思维链增量（reasoning_content）也算首 token：它和正文共用 max_tokens 预算，
 * 只认正文会把"想得久"误判成连接卡死。
 */
export async function streamCompletion(opts: {
  url: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  /**
   * false 时下发 `chat_template_kwargs.enable_thinking=false`：模板侧关思考。
   * 本机 8080 实测 reasoning_effort=none 首 token 13s、该开关 1.6s，且两者都不再产生
   * reasoning_content——但思维链会和正文共用 max_tokens 预算，不关就出现"整段思考、正文为空"。
   */
  enableThinking?: boolean;
  signal: AbortSignal;
  firstTokenMs?: number;
  hardMs?: number;
  onDelta: (text: string) => void;
}): Promise<StreamResult> {
  const ctrl = new AbortController();
  let firstTimedOut = false;
  let hardTimedOut = false;
  let sawDelta = false;

  const onAbort = () => ctrl.abort();
  if (opts.signal.aborted) ctrl.abort();
  else opts.signal.addEventListener("abort", onAbort, { once: true });

  const firstTimer = setTimeout(() => {
    if (!sawDelta) {
      firstTimedOut = true;
      ctrl.abort();
    }
  }, opts.firstTokenMs ?? 60_000);
  const hardTimer = setTimeout(() => {
    hardTimedOut = true;
    ctrl.abort();
  }, opts.hardMs ?? 120_000);

  try {
    let res: Response;
    try {
      res = await fetch(opts.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: opts.model,
          messages: opts.messages,
          stream: true,
          temperature: opts.temperature ?? 0.2,
          ...(opts.topP === undefined ? {} : { top_p: opts.topP }),
          ...(opts.reasoningEffort === undefined ? {} : { reasoning_effort: opts.reasoningEffort }),
          ...(opts.enableThinking === undefined ? {} : { chat_template_kwargs: { enable_thinking: opts.enableThinking } }),
          max_tokens: opts.maxTokens ?? 1500,
        }),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw this_abort_or_network(err, opts.signal, firstTimedOut, hardTimedOut);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new ChatStreamError(`chat HTTP ${res.status}: ${detail.slice(0, 300)}`, "http", res.status);
    }
    if (!res.body) throw new ChatStreamError("chat 响应无正文流", "network");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    let truncated = false;
    let usage: ChatUsage = {};

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        let stop = false;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === "[DONE]") {
            stop = true;
            break;
          }
          let json: {
            choices?: { delta?: { content?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }
          if (json.usage) {
            usage = {
              ...(typeof json.usage.prompt_tokens === "number"
                ? { inputTokens: json.usage.prompt_tokens }
                : {}),
              ...(typeof json.usage.completion_tokens === "number"
                ? { outputTokens: json.usage.completion_tokens }
                : {}),
            };
          }
          const choice = json.choices?.[0];
          if (choice?.finish_reason === "length") {
            truncated = true;
          }
          const delta = choice?.delta?.content;
          if (typeof delta === "string" && delta.length > 0) {
            sawDelta = true;
            clearTimeout(firstTimer);
            text += delta;
            opts.onDelta(delta);
          } else if (typeof choice?.delta?.reasoning_content === "string" && choice.delta.reasoning_content.length > 0) {
            sawDelta = true;
            clearTimeout(firstTimer);
          }
        }
        if (stop) break;
      }
    } catch (err) {
      throw this_abort_or_network(err, opts.signal, firstTimedOut, hardTimedOut);
    } finally {
      reader.releaseLock();
    }

    return { text, usage, truncated };
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(hardTimer);
    opts.signal.removeEventListener("abort", onAbort);
  }
}

function this_abort_or_network(
  err: unknown,
  callerSignal: AbortSignal,
  firstTimedOut: boolean,
  hardTimedOut: boolean,
): Error {
  if (callerSignal.aborted) return err instanceof Error ? err : new Error("client closed");
  if (firstTimedOut) return new ChatStreamError("首 token 超时", "timeout");
  if (hardTimedOut) return new ChatStreamError("生成硬超时", "timeout");
  return new ChatStreamError(err instanceof Error ? err.message : String(err), "network");
}