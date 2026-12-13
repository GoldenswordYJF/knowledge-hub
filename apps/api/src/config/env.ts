// 运行期配置：集中读取环境变量并给出安全默认值（依赖无关，供 Nest/Worker 复用）。
// 默认无外网出口；模型服务为宿主机进程，WSL 容器经 172.29.64.1 访问。

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`缺少必需环境变量 ${name}`);
  return v;
}
function num(name: string, def: number): number {
  const v = process.env[name];
  return v === undefined || v === "" ? def : Number(v);
}
const HOST = process.env.KH_HOST_IP ?? "172.29.64.1";
const EMBED_BASE_URL = process.env.EMBED_BASE_URL ?? `http://${HOST}:8081/v1`;

// 生产模式禁止公开 dev 常量密钥（会话/游标/加密均由其派生）。
const DEV_SECRET = "dev-only-insecure-secret-change-me";
if ((process.env.NODE_ENV ?? "development") === "production" && (process.env.APP_SECRET ?? DEV_SECRET) === DEV_SECRET) {
  throw new Error("生产模式必须设置非缺省 APP_SECRET");
}

/** 备用嵌入路：显式 EMBED_FALLBACK_URL 优先；未设置时由主路端口 8081 派生为 8082；设为空串关闭。 */
function embedFallbackUrl(): string | undefined {
  const raw = process.env.EMBED_FALLBACK_URL;
  if (raw === "") return undefined;
  if (raw) return raw;
  try {
    const u = new URL(EMBED_BASE_URL);
    if (u.port !== "8081") return undefined;
    u.port = "8082";
    return u.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: num("PORT", 4000),

  databaseUrl: req("DATABASE_URL"),
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",

  session: {
    cookieName: process.env.SESSION_COOKIE_NAME ?? "kh_session",
    ttlDays: num("SESSION_TTL_DAYS", 14),
    secret: process.env.APP_SECRET ?? DEV_SECRET,
  },

  device: {
    accessTtlSeconds: num("DEVICE_ACCESS_TTL_SECONDS", 15 * 60),
    refreshTtlSeconds: num("DEVICE_REFRESH_TTL_SECONDS", 30 * 24 * 60 * 60),
  },

  docs: {
    enabled:
      process.env.KH_DOCS_ENABLED === "1" ||
      (process.env.NODE_ENV ?? "development") !== "production",
  },

  security: {
    trustedProxyCidrs: (process.env.KH_TRUSTED_PROXY_CIDRS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  },

  minio: {
    endpoint: process.env.MINIO_ENDPOINT ?? "127.0.0.1:9000",
    accessKey: process.env.MINIO_ACCESS_KEY ?? "khadmin",
    secretKey: process.env.MINIO_SECRET_KEY ?? "",
    bucket: process.env.MINIO_BUCKET ?? "kh-objects",
    useSsl: (process.env.MINIO_USE_SSL ?? "false") === "true",
    region: process.env.MINIO_REGION ?? "us-east-1",
    // 预签名基址（内外网双地址）：缺省回落 MINIO_ENDPOINT。APP 在公网时设为公网可达地址。
    publicEndpoint: process.env.MINIO_PUBLIC_ENDPOINT ?? process.env.MINIO_ENDPOINT ?? "127.0.0.1:9000",
    publicUseSsl: (process.env.MINIO_PUBLIC_USE_SSL ?? process.env.MINIO_USE_SSL ?? "false") === "true",
  },

  // 预签名分片直传（M2-A A.4，契约 04 §5.5）：会话 24h、签名 URL 15min、分片缺省 8MiB。
  upload: {
    partSize: num("KH_UPLOAD_PART_SIZE", 8 * 1024 * 1024),
    sessionHours: num("KH_UPLOAD_SESSION_HOURS", 24),
    presignExpiresSec: num("KH_UPLOAD_PRESIGN_EXPIRES_SEC", 15 * 60),
    // complete 租约超时清扫阈值：须大于 complete 最长耗时（500MB 流式 sha256+copy 分钟级）。
    completingLeaseMs: num("KH_UPLOAD_COMPLETING_LEASE_MS", 60 * 60 * 1000),
    sweepWarmupMs: num("KH_UPLOAD_SWEEP_WARMUP_MS", 60_000),
    sweepMs: num("KH_UPLOAD_SWEEP_MS", 5 * 60 * 1000),
  },

  // 对象存储驱动：fs（本地文件系统，默认，无需外部服务）| minio（待镜像可达后启用）
  storage: {
    driver: (process.env.STORAGE_DRIVER ?? "fs") as "fs" | "minio",
    fsRoot: process.env.STORAGE_FS_ROOT ?? "var/objects",
  },

  // 对话模型（8080，宿主机 bonsai2-27b，文本 + 视觉）
  chat: {
    baseUrl: process.env.CHAT_BASE_URL ?? `http://${HOST}:8080/v1`,
    model: process.env.CHAT_MODEL ?? "bonsai2-27b",
  },
  // 嵌入模型：主路 8081（CUDA），备用 8082（NPU）；主路失败/超时自动切换。
  embed: {
    baseUrl: EMBED_BASE_URL,
    fallbackBaseUrl: embedFallbackUrl(),
    model: process.env.EMBED_MODEL ?? "qwen3-embedding-0.6b",
    dim: num("EMBED_DIM", 1024),
    maxTokens: num("EMBED_MAX_TOKENS", 512),
    // 索引侧每批 32 条 × ~370 ms ≈ 12 s，留 10 倍余量；查询侧 800 ms 超时即降级。
    indexTimeoutMs: num("EMBED_INDEX_TIMEOUT_MS", 120_000),
    queryTimeoutMs: num("EMBED_QUERY_TIMEOUT_MS", 800),
  },

  // 全库问答：严格稀疏零命中且最高稠密相似度低于该值时走“未找到”分支。
  // 实测（Qwen3-Embedding-0.6B，中文）：相关问句 0.76–0.86，无关问句 0.43–0.58。
  rag: {
    // Cross-Encoder 重排默认开（bge-reranker-v2-m3，2026-11-26 实测）：S0 gold MRR 0.930→0.984、
    // hard set MRR 0.361→1.0，两集 recall@10 不降，34/34 应用零超时（侧车须截断 max_length=512）。
    // 历史：bge-small-zh-v1.5 分数扁平（0.51–0.53）实测为负（开发记录 M1-C），故当时默认关。
    // RAG_RERANK_ENABLED=0 回退 RRF 基线；路由未配置/侧车不可用时自动降级，不阻塞问答。
    rerankEnabled: process.env.RAG_RERANK_ENABLED !== "0",
    sparseAlgorithm: process.env.SEARCH_SPARSE_ALGO === "ts_rank" ? "ts_rank" : "bm25",
    minDenseSim: num("RAG_MIN_DENSE_SIM", 0.65),
    pageFullTokens: num("RAG_PAGE_FULL_TOKENS", 60_000),
    totalDeadlineMs: num("RAG_TOTAL_DEADLINE_MS", 20_000),
    rerankTimeoutMs: num("RAG_RERANK_TIMEOUT_MS", 3_000),
    rerankCandidates: num("RAG_RERANK_CANDIDATES", 30),
    rerankTopN: num("RAG_RERANK_TOP_N", 12),
    // 补块门槛：低于该估算 token 的块（表格单元格、标题残片）不占每页的补块名额。
    // 实测「李群」问句：网页剪存的表格每格成一块，2 字词块稠密相似度 0.999 排在前，
    // 每页 2 个名额被「李群」「李群 / 流形」占满，正文定义块（排第 5）进不了上下文，
    // 模型只能答"未找到"。门槛取 8：词块 2–5，最弱的合法整句（"这套规则，就是群论。"）9。
    // 只影响 RAG 补块顺序，不删命中；整页都是词块时第二趟照旧放行，纯表格页不丢召回。
    minEvidenceTokens: num("RAG_MIN_EVIDENCE_TOKENS", 8),
    // 每篇进上下文的块数（上限 4，与文档内问答原有用值一致）。
    // 原缺省 2：一篇表格密集的剪存网页里，2 个名额常被"李群""尺寸"这类词块占满，
    // 正文定义块（同页融合排名第 3–5）进不去，模型只能拒答。实测「李群是什么」
    // 2 块时无正文、4 块时定义块以 0.988 重排分居首，答案从"未找到"变为带 [c1] 的回答。
    // 总量仍受 CONTEXT_BUDGET_TOKENS 与 rerankTopN 约束；RAG_CHUNKS_PER_DOC=2 可回退。
    chunksPerDoc: num("RAG_CHUNKS_PER_DOC", 4),
    // 裸关键词「补一次主题综述」：门禁放行、资料也进了上下文，但只给关键词时 27B 仍按提示词
    // 第 2 条回一句"未找到"（实测「无人机」重排 0.276、稠密 0.87、稀疏命中 95、12 块 1260 字，
    // 仍拒答；同批资料换成问句立刻出 351 字答案）。开关只影响这类输入的第二次生成。
    // RAG_TOPIC_DIGEST=0 即回到"关键词拒答 → 只给文件清单"的原行为。
    topicDigest: process.env.RAG_TOPIC_DIGEST !== "0",
    // 无答案门禁：最高重排分低于该值判无答案。v2-m3 标定（2026-11-26）：无关问句 ≤0.0041、
    // gold 正例 ≥0.2004、最弱合法命中（关键词+类型过滤）0.0698，0.02 居于间隔中部。
    // 2026-12-05 fp16 权重（KH_RERANK_DTYPE=float16，省约 1 GiB 显存）复测：无关 ≤0.0165、
    // 合法 ≥0.1206，分数只在小数第 4 位有差，0.02 仍适用（开发记录 E-77）。
    // 置空显式关闭；分数尺度因模型而异，换模型须重新标定。
    minRerankScore: process.env.RAG_MIN_RERANK_SCORE === ""
      ? null
      : process.env.RAG_MIN_RERANK_SCORE === undefined
        ? 0.02
        : Number(process.env.RAG_MIN_RERANK_SCORE),
  },

  // STS/ColBERT 召回路：sidecar 为宿主机进程，WSL 经 HOST 访问。默认关（对齐 parser.ocr/asr）。
  // 开启后在 dense/sparse 之外贡献一路 MaxSim 排序，参与 RRF；sidecar 不可用或无 token 时静默降级。
  sts: {
    enabled: process.env.STS_ENABLED === "1",
    baseUrl: process.env.STS_BASE_URL ?? `http://${HOST}:8083`,
    model: process.env.STS_MODEL ?? "jina-colbert-v2",
    revision: process.env.STS_REVISION ?? "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
    tokenizerHash: process.env.STS_TOKENIZER_HASH ?? "60aeacc24f3d75c34628dfee5b7fed4bcce9a55def52b49f62a0b09d65a44b0b",
    providerId: process.env.STS_PROVIDER_ID ?? "0190f000-0000-7000-8000-000000000001",
    dim: 128,
    queryTokens: 32,
    documentTokens: 512,
    // dense 候选近邻池大小；查询侧 query+score 需 ≤800ms。
    recallPool: num("STS_RECALL_POOL", 300),
    queryTimeoutMs: num("STS_QUERY_TIMEOUT_MS", 800),
    scoreTimeoutMs: num("STS_SCORE_TIMEOUT_MS", 800),
    // 索引侧批量编码超时（与 scripts/encode-sts-gold.ts 一致）；失败仅降级，不阻塞索引。
    encodeTimeoutMs: num("STS_ENCODE_TIMEOUT_MS", 120_000),
  },

  // L1 话题层（提案 §4.2）：每篇 1~4 个话题（硬上限 6），层级五档，核心判据 = 标题命中或 ≥3 块提及。
  // 关掉只影响新话题产出，已落库的 kg_* 与文档层 page_edges 不受影响。
  topics: {
    enabled: process.env.KH_TOPICS !== "0",
    maxPerDoc: num("KH_TOPICS_MAX_PER_DOC", 4),
    hardCap: num("KH_TOPICS_HARD_CAP", 6),
    coreMinChunks: num("KH_TOPICS_CORE_MIN_CHUNKS", 3),
    maxChunks: num("KH_TOPICS_MAX_CHUNKS", 24),
    maxTokens: num("KH_TOPICS_MAX_TOKENS", 12_000),
    // 一次作业处理的页数：全量 ≈143 页 / 6 页一批 ≈24 个作业，单批 27B 约 6~10 分钟，
    // 租约与温度墙都按批给（提案 §9.7）。
    batchPages: num("KH_TOPICS_BATCH_PAGES", 6),
    maxAttempts: num("KH_TOPICS_MAX_ATTEMPTS", 3),
    sweepMs: num("KH_TOPICS_SWEEP_MS", 30_000),
    // 合并候选：归一名不同但嵌入 cos≥0.90 且同层级 ⇒ 只写 merged_into 当候选，人工 confirm 才置 merged。
    mergeCos: num("KH_TOPICS_MERGE_COS", 0.9),
    // 边权下限：cooccur 至少 1 个共现块，normalized 至少 2 篇支撑文档（提案 §3.1 规则 2）。
    normalizedMinDocs: num("KH_TOPICS_NORMALIZED_MIN_DOCS", 2),
  },

  knowledge: {
    enabled: process.env.KH_KNOWLEDGE !== "0",
    maxChunks: num("KH_KNOWLEDGE_MAX_CHUNKS", 40),
    maxTokens: num("KH_KNOWLEDGE_MAX_TOKENS", 18_000),
    // 单次调用产出上限：贪心解码在长输出上易复读直到 max_tokens，收紧上限换取「部分成功」。
    maxNodes: num("KH_KNOWLEDGE_MAX_NODES", 12),
    maxRelations: num("KH_KNOWLEDGE_MAX_RELATIONS", 24),
    leaseMs: num("KH_KNOWLEDGE_LEASE_MS", 120_000),
    sweepMs: num("KH_KNOWLEDGE_SWEEP_MS", 30_000),
    retainRuns: num("KH_KNOWLEDGE_RETAIN_RUNS", 10),
    maxAttempts: num("KH_KNOWLEDGE_MAX_ATTEMPTS", 5),
    // GraphRAG 知识节点召回：活跃发布中的节点按嵌入近邻 → 证据 → 块，参与 RRF。
    // 无活跃发布或无嵌入节点时静默降级。节点规模远小于块数（当前百级），故精确扫描。
    // 默认关（对齐 sts/ocr/asr）：S0 gold 已被 dense+STS 饱和，开启后近义块稀释 top-K
    // （recall@10 1.0→0.989、top1 0.903→0.871）；需非饱和 gold set 证明边际价值再上默认。
    recallEnabled: process.env.KH_KNOWLEDGE_RECALL === "1",
    recallK: num("KH_KNOWLEDGE_RECALL_K", 30),
  },

  // 转换预览（docx/pptx/csv）：服务端要把整份对象读进内存解包，须先卡体积再读字节。
  // 上限按「现网最大 docx 53 KB、最大 pptx 7.8 MB」留两个数量级余量；超限走下载，不改既有可预览文件。
  preview: {
    convertMaxMb: num("KH_CONVERT_MAX_MB", 64),
  },

  // 文本抽取（设计 3.3.4）：Python 解析器子进程，产物走临时文件而非 stdout。
  parser: {
    python: process.env.KH_PARSER_PY ?? "",
    script: process.env.KH_PARSER_SCRIPT ?? "",
    tmpRoot: process.env.KH_PARSER_TMP ?? "var/tmp",
    // 设计 3.3.12：大 PDF 分页解析，超时 10 分钟失败。
    timeoutMs: num("KH_PARSE_TIMEOUT_MS", 600_000),
    // OCR 为可选增强，缺省关闭 ⇒ 现网行为与今天逐字节一致。开启后图片与无文本层的 PDF 页走 RapidOCR。
    ocr: process.env.KH_OCR === "1",
    // 识别器装在独立解释器（.venv-ocr），与线上 .venv-parser 隔离。
    ocrPython: process.env.KH_OCR_PY ?? "",
    // 单份文档最多识别页数：实测 2.5–4.3 s/页，不设限会让整册扫描件把 worker 钉死几十分钟。
    ocrMaxPages: num("KH_OCR_MAX_PAGES", 50),
    // 单页正文图的内联识别上限：实测最大剪藏页 30 图（PPT 那篇），50 留余量；超限的图只记 skipped 不排队。
    ocrMaxImages: num("KH_OCR_MAX_IMAGES", 50),
    // 语音转写为可选增强，缺省关闭；开启后音频走 paraformer-zh int8 + silero VAD（.venv-asr）。
    asr: process.env.KH_ASR === "1",
    asrPython: process.env.KH_ASR_PY ?? "",
    // 单份音频时长上限：解满一条 1 h 录音约 230 MB 波形，超限让用户先切片而不是撑满解析超时。
    asrMaxSeconds: num("KH_ASR_MAX_SECONDS", 3600),
  },

  // 网页剪藏/指定链接抓取（F-10）。白名单走 system_settings.crawl.whitelist（空=拒绝）。
  // 私网/环回一律拒绝；KH_CRAWL_ALLOW_PRIVATE=1 仅供离线夹具探针使用，生产不得开启。
  crawl: {
    timeoutMs: num("KH_CRAWL_TIMEOUT_MS", 15_000),
    maxRedirects: num("KH_CRAWL_MAX_REDIRECTS", 5),
    // 20 MiB：微信公众号正文页实测 12.45 MB（其中内联脚本 8.3 MB），5 MiB 会把正常文章挡成终态失败。
    maxBytes: num("KH_CRAWL_MAX_BYTES", 20 * 1024 * 1024),
    allowPrivate: process.env.KH_CRAWL_ALLOW_PRIVATE === "1",
    maxUrlsPerRequest: num("KH_CRAWL_MAX_URLS", 10),
    rateWindowMs: num("KH_CRAWL_RATE_WINDOW_MS", 10 * 60_000),
    rateMaxUrls: num("KH_CRAWL_RATE_MAX_URLS", 30),
  },

  // 备份（M1-E）：pg_dump 在 kh-pg 容器内执行，产物落本地备份目录。
  // 保留期清理（6.8）：软删天数在 system_settings.retention.days；热身后按周期扫描。
  retention: {
    warmupMs: num("KH_RETENTION_WARMUP_MS", 60_000),
    sweepMs: num("KH_RETENTION_SWEEP_MS", 24 * 60 * 60 * 1000),
  },

  backup: {
    dir: process.env.BACKUP_DIR ?? "var/backups",
    pgContainer: process.env.KH_PG_CONTAINER ?? "kh-pg",
    pgUser: process.env.KH_PG_USER ?? "kh",
    pgDatabase: process.env.KH_PG_DB ?? "kh",
  },

  bootstrapAdmin: {
    email: process.env.BOOTSTRAP_ADMIN_EMAIL ?? "admin@kh.local",
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD ?? "",
  },

  // 移动客户端公开配置（GET /client/config，M2-A A.1）。
  client: {
    deepLinkHost: process.env.KH_DEEP_LINK_HOST ?? "",
  },
} as const;
