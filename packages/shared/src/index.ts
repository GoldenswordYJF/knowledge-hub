// M1 范围常量（后续迁入 API/Worker 共用的枚举与契约类型）
export const M1_FEATURES = [
  "auth",
  "space",
  "acl",
  "ingest",
  "index",
  "search",
  "rag",
  "approval",
  "backup",
] as const;

export type M1Feature = (typeof M1_FEATURES)[number];

export const EMBED_MODEL = "qwen3-embedding-0.6b";
export const EMBED_DIM = 1024;
export const CHUNK_MAX_TOKENS = 512;

/** BullMQ 接入/索引队列名与作业载荷（API 入队，Worker 消费）。 */
export const INGEST_QUEUE = "kh-ingest";

/**
 * 人工识别的标记值（写进 `ingestion_jobs.parser`）：OCR 结果只在任务行里留痕，
 * 不进 BullMQ 载荷——对账重放（worker-main）不带载荷扩展字段，行上的标记才靠得住。
 */
export const MANUAL_OCR_PARSER = "ocr-rapidocr-manual";

/** RapidOCR 能解码的图片格式，也是「识别文字」按钮的准入集合（gif/svg/avif/ico 识别不出正文）。 */
export const OCR_IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "tif", "tiff", "bmp"] as const;

/**
 * 内联识别（纯图页正文图）写入 `object_ocr.engine` 的标识。
 * 版本进主键：换识别器或预处理口径就换串，旧行保留，覆盖率可按 engine 对比，不必清库。
 */
export const OCR_INLINE_ENGINE = "rapidocr-1.3.24-inline";

/** 备份队列：API 建记录后投递，Worker 执行 pg_dump + 对象镜像（设计 5.12）。 */
export const BACKUP_QUEUE = "kh-backup";

export const KNOWLEDGE_QUEUE = "kh-knowledge";

/**
 * L1 话题层队列（提案 §4.2）：不复用 kh-knowledge 的 run 载荷——话题层没有发布态，
 * 派发单位是「空间 + 一批脏页」，可停可续。
 */
export const TOPICS_QUEUE = "kh-topics";
export const TOPIC_LEVELS = ["需求", "方案", "实现", "器件", "参数"] as const;
export type TopicLevel = (typeof TOPIC_LEVELS)[number];
export const TOPIC_EDGE_KINDS = ["cooccur", "normalized", "link"] as const;
export type TopicEdgeKind = (typeof TOPIC_EDGE_KINDS)[number];

export interface TopicJobData {
  spaceId: string;
  pageIds: string[];
  batch: number;
  attempt: number;
}

export const KNOWLEDGE_EXTRACTOR_VERSION = "knowledge-extractor-v2";
export const KNOWLEDGE_PROMPT_VERSION = "knowledge-two-stage-v2";
export const KNOWLEDGE_SCHEMA_VERSION = "knowledge-schema-v1";
export const KNOWLEDGE_NODE_TYPES = ["concept", "entity", "method", "component", "parameter", "conclusion"] as const;
export const KNOWLEDGE_RELATION_TYPES = [
  "is_a",
  "part_of",
  "depends_on",
  "implements",
  "uses",
  "produces",
  "has_parameter",
  "constrains",
  "causes",
  "contrasts_with",
  "applies_to",
] as const;

export type KnowledgeNodeType = (typeof KNOWLEDGE_NODE_TYPES)[number];
export type KnowledgeRelationType = (typeof KNOWLEDGE_RELATION_TYPES)[number];

export interface KnowledgeJobData {
  runId: string;
  attempt: number;
}

export type BackupKind = "manual" | "scheduled" | "pre_upgrade";

export interface BackupJobData {
  backupId: string;
  kind: BackupKind;
}

/** 一次索引作业：定位摄取任务与页面（载荷契约见接口设计 4.4/5.5）。 */
export interface IngestJobData {
  pageId: string;
  /** ingestion_jobs.id：既是任务台账主键，也是队列去重键的组成部分。 */
  jobId?: string;
  /** 期望索引到的内容版本；Worker 以页面当前 index_version 为准落库。 */
  indexVersion?: number;
  kind?: "note" | "upload" | "rebuild" | "clip" | "crawl";
  objectId?: string | null;
  /** 解析器名（pdf/docx/pptx/markdown-passthrough/description-only）。 */
  parserHint?: string;
  /** 已尝试次数：参与去重键，崩溃回收后的重新入队不会被旧键吞掉。 */
  attempt?: number;
  /** 重建时切换嵌入模型（验收 7.7 第 9 行）；缺省沿用运行配置。 */
  embedModel?: string;
}

/**
 * 粗略 token 估算：CJK 每字记 1，拉丁/数字按词记 1。Qwen 系分词器对中文接近逐字、
 * 对英文接近逐词，用于把分块控制在 CHUNK_MAX_TOKENS 内，无需外部分词库。
 */
export function estimateTokens(text: string): number {
  const cjk = text.match(/[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/g)?.length ?? 0;
  const latin = text.match(/[A-Za-z0-9]+/g)?.length ?? 0;
  return cjk + latin;
}

/**
 * 引用锚点：笔记按行区间定位（startLine/endLine），文件页按设计 3.3.3 的
 * {page_no, paragraph_index} 定位；两者在引用回跳时择一存在即可。
 */
export interface ChunkAnchor {
  startLine?: number;
  endLine?: number;
  pageNo?: number;
  paragraphIndex?: number;
  /** 图内文字块的来源对象（object_ocr 的键）：引用回跳要能定位到那张图。 */
  objectId?: string;
}

/** 一个可索引文本块（尚未嵌入）。 */
export interface ChunkDraft {
  ordinal: number;
  title: string;
  headingPath: string;
  text: string;
  tokenCount: number;
  anchor: ChunkAnchor;
}

// 按句子边界把超长段切成不超过 maxTokens 的片段。
function splitLongParity(text: string, maxTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) return [text];
  const sentences = text.match(/[^。！？；\n]+[。！？；\n]?/g) ?? [text];
  const out: string[] = [];
  let buf = "";
  for (const s of sentences) {
    if (buf && estimateTokens(buf + s) > maxTokens) {
      out.push(buf.trim());
      buf = s;
    } else {
      buf += s;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

/**
 * 轻量 Markdown 分块：按标题层级维护 headingPath，段落（空行分隔）贪心累积到
 * maxTokens；单段超限按句切分。正式的重型解析（PDF/Docling）在解析 Worker 追加，
 * 但分块与嵌入契约与此一致，故本函数可被 Worker 直接复用。
 */
export function chunkMarkdown(
  markdown: string,
  opts: { maxTokens?: number; pageTitle?: string } = {},
): ChunkDraft[] {
  const maxTokens = opts.maxTokens ?? CHUNK_MAX_TOKENS;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  // 标题栈：index=层级-1，存该层最新标题文本。
  const headings: string[] = [];
  const chunks: ChunkDraft[] = [];
  let buf: string[] = [];
  let bufTokens = 0;
  let bufStart = -1;
  let bufEnd = -1;
  let curPath = "";

  const flush = () => {
    if (!buf.length) return;
    const text = buf.join("\n").trim();
    if (text) {
      for (const piece of splitLongParity(text, maxTokens)) {
        chunks.push({
          ordinal: chunks.length,
          title: opts.pageTitle ?? "",
          headingPath: curPath,
          text: piece,
          tokenCount: estimateTokens(piece),
          anchor: { startLine: bufStart, endLine: bufEnd },
        });
      }
    }
    buf = [];
    bufTokens = 0;
    bufStart = -1;
    bufEnd = -1;
  };

  lines.forEach((rawLine, i) => {
    const line = rawLine.replace(/\s+$/, "");
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      headings.length = level - 1;
      headings[level - 1] = heading[2]!.trim();
      curPath = headings.filter(Boolean).join(" > ");
      return;
    }
    if (line.trim() === "") {
      flush();
      return;
    }
    if (bufStart === -1) bufStart = i + 1;
    bufEnd = i + 1;
    const pieceTokens = estimateTokens(line);
    if (buf && bufTokens + pieceTokens > maxTokens) {
      flush();
      bufStart = i + 1;
      bufEnd = i + 1;
    }
    buf.push(line);
    bufTokens += pieceTokens;
  });
  flush();
  return chunks;
}

/**
 * 文件页分块（设计 3.3.3/3.3.4）：逐单元（PDF 页、PPTX 页、DOCX 整篇）复用
 * chunkMarkdown，保证同一 512 token 契约；锚点改写为 {pageNo, paragraphIndex}，
 * 引用回跳因此能直接定位原文页码与段号，而不是抽取文本的行号。
 * 页标记只进锚点，不进正文：注入 "## 第 N 页" 会污染标题栈与 jieba 倒排权重。
 */
export function chunkFilePages(
  pages: { pageNo?: number; text: string }[],
  opts: { maxTokens?: number; pageTitle?: string } = {},
): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  for (const page of pages) {
    if (!page.text?.trim()) continue;
    const starts = paragraphStartLines(page.text);
    for (const draft of chunkMarkdown(page.text, opts)) {
      out.push({
        ...draft,
        ordinal: out.length,
        anchor: {
          paragraphIndex: indexOfParagraph(starts, draft.anchor.startLine ?? 1),
          ...(page.pageNo ? { pageNo: page.pageNo } : {}),
        },
      });
    }
  }
  return out;
}

/** 空行分隔的段落起点（1 基行号），用于把块行号映射回段号。 */
function paragraphStartLines(text: string): number[] {
  const starts: number[] = [];
  let inBlock = false;
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      if (line.trim() === "") {
        inBlock = false;
        return;
      }
      if (!inBlock) {
        starts.push(i + 1);
        inBlock = true;
      }
    });
  return starts;
}

function indexOfParagraph(starts: number[], line: number): number {
  let idx = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i]! > line) break;
    idx = i;
  }
  return idx;
}

/**
 * OpenAI 兼容嵌入客户端（Qwen3-Embedding：主路 8081 CUDA，备用 8082 NPU，/v1/embeddings）。
 * baseUrl 已含 /v1；按 batchSize 分批，返回与输入等长且顺序一致的向量数组。
 * 主路连接失败/超时/HTTP 错误时切到 fallbackBaseUrl（同一次调用内保持切换，避免来回抖动）。
 * 无 IO 框架依赖，供 API 同步链路和 Worker 异步链路共用。
 */
export async function embedTexts(
  texts: string[],
  cfg: {
    baseUrl: string;
    fallbackBaseUrl?: string;
    model: string;
    dim?: number;
    batchSize?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const doFetch = cfg.fetchImpl ?? fetch;
  const batchSize = Math.max(1, cfg.batchSize ?? 32);
  const out: number[][] = [];
  let base = cfg.baseUrl.replace(/\/$/, "");
  let failedOver = false;
  const deadline = cfg.timeoutMs ? Date.now() + cfg.timeoutMs : undefined;

  const fetchBatch = async (url: string, batch: string[]): Promise<{ index: number; embedding: number[] }[]> => {
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) throw new DOMException("embed timeout", "TimeoutError");
    const ctrl = remaining ? new AbortController() : undefined;
    const timer = ctrl ? setTimeout(() => ctrl.abort(new DOMException("embed timeout", "TimeoutError")), remaining) : undefined;
    try {
      const res = await doFetch(`${url}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: cfg.model, input: batch }),
        signal: ctrl?.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`embed HTTP ${res.status}: ${detail.slice(0, 200)}`);
      }
      const json = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
      const ordered = [...(json.data ?? [])].sort((a, b) => a.index - b.index);
      if (ordered.length !== batch.length) {
        throw new Error(`embed 数量不符：请求 ${batch.length} 返回 ${ordered.length}`);
      }
      return ordered;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let ordered: { index: number; embedding: number[] }[];
    try {
      ordered = await fetchBatch(base, batch);
    } catch (err) {
      const fallback = cfg.fallbackBaseUrl?.replace(/\/$/, "");
      if (!fallback || failedOver || fallback === base) throw err;
      console.warn(`[embed] 主路 ${base} 失败，切换备用 ${fallback}: ${String(err)}`);
      base = fallback;
      failedOver = true;
      ordered = await fetchBatch(base, batch);
    }
    for (const r of ordered) out.push(r.embedding);
  }
  if (out.some((v) => v.some((n) => !Number.isFinite(n)))) throw new Error("embed 返回非法数值");
  if (cfg.dim && out.some((v) => v.length !== cfg.dim)) {
    throw new Error(`embed 维度不符：期望 ${cfg.dim}`);
  }
  return out;
}

export type RerankResult = { index: number; score: number };

export async function rerankTexts(
  query: string,
  documents: string[],
  cfg: {
    baseUrl: string;
    model: string;
    topN: number;
    timeoutMs?: number;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<RerankResult[]> {
  if (documents.length === 0) return [];
  const topN = Math.min(Math.max(1, Math.trunc(cfg.topN)), documents.length);
  const ctrl = cfg.timeoutMs ? new AbortController() : undefined;
  const timer = ctrl ? setTimeout(() => ctrl.abort(new DOMException("rerank timeout", "TimeoutError")), cfg.timeoutMs) : undefined;
  try {
    const res = await (cfg.fetchImpl ?? fetch)(`${cfg.baseUrl.replace(/\/$/, "")}/rerank`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: cfg.model, query, documents, top_n: topN }),
      signal: ctrl?.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`rerank HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    const json = (await res.json()) as { results?: { index?: unknown; relevance_score?: unknown }[] };
    const rows = json.results;
    if (!Array.isArray(rows)) throw new Error("rerank 响应缺少 results");
    const seen = new Set<number>();
    const results = rows.map((row) => {
      const index = row?.index;
      const score = row?.relevance_score;
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= documents.length) {
        throw new Error("rerank 返回非法 index");
      }
      if (typeof score !== "number" || !Number.isFinite(score)) throw new Error("rerank 返回非法分数");
      if (seen.has(index as number)) throw new Error("rerank 返回重复 index");
      seen.add(index as number);
      return { index: index as number, score };
    });
    if (results.length !== topN) throw new Error("rerank 返回数量不符");
    return results.sort((a, b) => b.score - a.score || a.index - b.index);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * UUIDv7（RFC 9562）：48 位毫秒时间戳 + 版本/变体位 + 随机填充，时间有序、索引友好。
 * 主键统一由应用生成（见设计 6.1）。
 */
export function uuidv7(now: number = Date.now()): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[0] = Math.floor(now / 2 ** 40) & 0xff;
  b[1] = Math.floor(now / 2 ** 32) & 0xff;
  b[2] = Math.floor(now / 2 ** 24) & 0xff;
  b[3] = (now >> 16) & 0xff;
  b[4] = (now >> 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = (b[6]! & 0x0f) | 0x70; // version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC variant
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
