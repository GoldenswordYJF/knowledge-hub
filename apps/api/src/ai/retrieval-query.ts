import type { ChatMessage } from "./chat-client";

const EXPLICIT_REFERENCE_RE = /^(?:(?:它|其)(?:的|有|是|怎么|如何|为什么|哪些|什么|还|又|吗|呢)|这个|那个|这份|那份|该文档|该文件|上述|前面|刚才|上面)/;
const FOLLOWUP_PREFIX_RE = /^(?:有哪些|有什么|哪些|为什么|为何|怎么|如何|多少|吗|呢|继续|还有|详细|具体|再说|展开)/;
const LATIN_TOPIC_RE = /[A-Za-z0-9]{2,}/;

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function isFollowUp(message: string): boolean {
  if (!message) return false;
  if (EXPLICIT_REFERENCE_RE.test(message)) return message.length <= 40;
  return FOLLOWUP_PREFIX_RE.test(message) && message.length <= 24 && !LATIN_TOPIC_RE.test(message);
}

/**
 * 裸关键词题：没有疑问表达、不是追问、长度像标题而不像句子。
 * 这类输入没有"要回答的具体问题"，QA 提示词的第 2 条只会把它推到"未找到"——
 * 实测「无人机」门禁全过（重排 0.276、稠密 0.87、稀疏命中 95）、12 块 1260 字真资料入上下文，
 * 模型仍回「知识库中未找到相关内容」；同一批资料换成问句立刻出答案。
 * 疑问表达按子串匹配即可（中文疑问词多是短词），追问前缀必须排除，
 * 否则「继续」「有哪些」会被当成关键词题去综述。
 */
const ASK_MARKER_RE =
  /[?？]|吗|怎么|怎样|如何|为什么|为何|哪些|哪个|哪种|哪里|什么|多少|是否|是不是|能不能|可不可以|有没有|需不需要|何时|几点|谁|介绍|说说|讲讲|总结一下|列一下|对比|区别|关系/;

export function isBareTopicQuery(message: string): boolean {
  const t = message.replace(/\s+/g, " ").trim();
  if (!t || t.length > 16) return false;
  if (ASK_MARKER_RE.test(t)) return false;
  return !isFollowUp(t);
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
