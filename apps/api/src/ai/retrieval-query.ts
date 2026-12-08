import type { ChatMessage } from "./chat-client";

const EXPLICIT_REFERENCE_RE = /^(?:(?:它|其)(?:的|有|是|怎么|如何|为什么|哪些|什么|还|又|吗|呢)|这个|那个|这份|那份|该文档|该文件|上述|前面|刚才|上面)/;
const FOLLOWUP_PREFIX_RE = /^(?:有哪些|有什么|哪些|为什么|为何|怎么|如何|多少|吗|呢|继续|还有|详细|具体|再说|展开)/;
const LATIN_TOPIC_RE = /[A-Za-z0-9]{2,}/;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isFollowUp(message: string): boolean {
  if (!message) return false;
  if (EXPLICIT_REFERENCE_RE.test(message)) return message.length <= 40;
  return FOLLOWUP_PREFIX_RE.test(message) && message.length <= 24 && !LATIN_TOPIC_RE.test(message);
}

export function buildRetrievalQuery(message: string, prior: ChatMessage[]): string {
  const current = normalize(message);
  if (!current || !isFollowUp(current)) return current;

  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const item = prior[i]!;
    if (item.role !== "user") continue;
    const anchor = normalize(item.content);
    if (!anchor || isFollowUp(anchor)) continue;
    return `${anchor.slice(0, 240)} ${current}`;
  }
  return current;
}
