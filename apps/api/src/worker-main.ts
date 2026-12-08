import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Worker } from "bullmq";
import IORedis from "ioredis";
import { embedTexts, BACKUP_QUEUE, INGEST_QUEUE, KNOWLEDGE_QUEUE, MANUAL_OCR_PARSER, TOPICS_QUEUE, type BackupJobData, type IngestJobData, type KnowledgeJobData, type TopicJobData } from "@kh/shared";
import { env } from "./config/env";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import { IndexingModule } from "./indexing/indexing.module";
import { IndexingService } from "./indexing/indexing.service";
import { QueueModule } from "./queue/queue.module";
import { IngestProducer } from "./queue/ingest.producer";
import { JobsModule } from "./jobs/jobs.module";
import { JobsService } from "./jobs/jobs.service";
import { PagesModule } from "./pages/pages.module";
import { PagesService } from "./pages/pages.service";
import { ParserModule } from "./parser/parser.module";
import { ImageOcrService } from "./parser/image-ocr.service";
import { OCR_IMAGE_FORMATS, ParseTerminalError, ParserService } from "./parser/parser.service";
import { StorageModule } from "./storage/storage.module";
import { STORAGE, type StoragePort } from "./storage/storage.port";
import { ModelModule } from "./model/model.module";
import { ModelGatewayService } from "./model/model-gateway.service";
import { GateError } from "./model/gate-error";
import { BackupExecutor } from "./backup/backup.executor";
import { RetentionModule } from "./retention/retention.module";
import { RetentionService } from "./retention/retention.service";
import { UploadsModule } from "./uploads/uploads.module";
import { UploadSessionService } from "./uploads/upload-session.service";
import { SettingsModule } from "./settings/settings.module";
import { SettingsService } from "./settings/settings.service";
import { GraphModule } from "./graph/graph.module";
import { GraphService } from "./graph/graph.service";
import { KnowledgeModule } from "./knowledge/knowledge.module";
import { KnowledgeService } from "./knowledge/knowledge.service";
import { TopicsModule } from "./topics/topics.module";
import { TopicService } from "./topics/topic.service";
import { runCrawl } from "./crawls/crawl-runner";
import { CrawlTerminalError } from "./crawls/crawl-url";
import { createReconcileSweeper } from "./worker-reconcile";

@Module({
  imports: [
    PrismaModule,
    IndexingModule,
    QueueModule,
    JobsModule,
    PagesModule,
    ParserModule,
    StorageModule,
    ModelModule,
    RetentionModule,
    SettingsModule,
    GraphModule,
    KnowledgeModule,
    TopicsModule,
    UploadsModule,
  ],
  providers: [BackupExecutor],
})
class WorkerModule {}

/** 设计 5.5 退避节奏：5s / 30s / 120s，第 4 次仍失败则置 failed。 */
const BACKOFF_MS = [5000, 30000, 120000, 120000];

/** 一次极小的嵌入调用即健康探针：嵌入不可用时不把 paused 任务打成重试风暴。 */
async function embedHealthy(gateway: ModelGatewayService): Promise<boolean> {
  try {
    const route = await gateway.resolve("global", "", "embedding");
    await embedTexts(["kh-probe"], {
      baseUrl: route.baseUrl,
      fallbackBaseUrl: env.embed.fallbackBaseUrl,
      model: route.model,
      dim: env.embed.dim,
      timeoutMs: env.embed.queryTimeoutMs,
    });
    return true;
  } catch {
    return false;
  }
}

/** 对账重放所需的任务行。 */
interface ReplayRow {
  id: string;
  page_id: string;
  kind: string;
  attempts: number;
}

interface Deps {
  prisma: PrismaService;
  indexing: IndexingService;
  jobs: JobsService;
  pages: PagesService;
  parser: ParserService;
  imageOcr: ImageOcrService;
  storage: StoragePort;
  gateway: ModelGatewayService;
  settings: SettingsService;
  graph: GraphService;
  knowledge: KnowledgeService;
  enqueueReplay: (row: ReplayRow) => Promise<void>;
}

/**
 * 抽取结果只有三类需要区分：
 * - `index`：沿用原路径（暂存版本→翻转），含"没抽取但必须重建"的普通重建；
 * - `index + note`：人工识别没有新正文，仍然完整走一遍索引，只把结论补在任务上——
 *   否则「写完正文 Worker 崩、重跑判为没变化」的页会永远停在没向量化状态却 ready；
 * - `empty`：识别彻底没有正文可索引，落 failed（带 3.3.12 异常码）。
 */
type ExtractResult =
  | { action: "index"; note?: string }
  | { action: "empty"; message: string; code: string };

/** 逐页（页号 + 正文）指纹：不比 warnings/meta，否则每次点按钮都会判成"有变化"。 */
function pagesSig(pages: { pageNo?: number; text?: string }[]): string {
  return pages.map((p, i) => `${p.pageNo ?? i}\u0000${p.text ?? ""}`).join("\n");
}

/**
 * 抽取 file 页正文（设计 3.3.4）：读对象字节 → Python 解析器 → CAS 写回 pages[]。
 * 人工识别（`claimed.parser` 标记）额外允许在"已解析"的页面上重跑一次 OCR。
 */
async function extractPage(
  deps: Deps,
  pageId: string,
  claimed: { kind: string; parser: string | null },
): Promise<ExtractResult> {
  const page = await deps.prisma.page.findUnique({
    where: { id: pageId },
    select: { revision: true, content: true },
  });
  const c = (page?.content ?? {}) as {
    schema?: string;
    storageKey?: string;
    mime?: string;
    filename?: string;
    parsed?: boolean;
    pages?: { pageNo?: number; text?: string }[];
    url?: string;
    status?: string;
    markdown?: string;
  };
  if (page && c.schema === "webclip-v1") {
    const out = await runCrawl(deps, pageId, page.revision, c);
    if (out.action !== "index") return out;
    // 纯图页 OCR：正文图按**对象**识别一次（结果进 object_ocr，索引时续排 ordinal 追加块）。
    // 只在正文已落库时识别，否则图还没登记完，白烧一遍还要重来。
    const s = await deps.imageOcr.ocrPageImages(pageId);
    if (!s.requested) return out;
    const tail = `正文图 ${s.requested} 张：命中 ${s.hit} · 无字 ${s.empty} · 失败 ${s.failed} · 跳过 ${s.declined}${s.note ? ` · ${s.note}` : ""}`;
    return { action: "index", note: out.note ? `${out.note}；${tail}` : tail };
  }
  if (!page || c.schema !== "file-v1" || !c.storageKey) return { action: "index" };

  const format = ParserService.formatOf(c.mime ?? "", c.filename ?? "");
  // 标记只在「人工识别 + 重建类任务」同时成立时生效：正文编辑会把同一行的 kind 改成
  // note 而不清 parser（jobs.service 复用不写该列），届时必须按普通摄取走，不能重跑 OCR。
  const forceOcr =
    claimed.parser === MANUAL_OCR_PARSER &&
    claimed.kind === "rebuild" &&
    (format === "pdf" || OCR_IMAGE_FORMATS.has(format));
  if (!forceOcr) {
    if (c.parsed) return { action: "index" };
    if (!deps.parser.supports(format)) return { action: "index" }; // 无 M1 解析器 → 描述检索（F-11）；图片仅在开 OCR 后抽取
  }

  const body = await deps.storage.get(c.storageKey);
  const doc = await deps.parser.parse(body, format, forceOcr ? { forceOcr: true } : undefined);
  if (forceOcr) {
    const hadText = (c.pages ?? []).some((p) => (p.text ?? "").trim());
    if (!(doc.pages ?? []).some((p) => (p.text ?? "").trim())) {
      if (hadText || c.parsed) {
        // 识别不出新东西但旧正文还在：不写库，但要照原正文重建一次索引。
        return { action: "index", note: "识别结果为空，保留原正文" };
      }
      return { action: "empty", message: "识别结果为空，未写入正文", code: "OCR_EMPTY" };
    }
    if (pagesSig(doc.pages) === pagesSig(c.pages ?? [])) {
      // 正文没变化同样不跳过索引：抽取写库和置 ready 之间崩掉的页，只有重跑一遍
      // 嵌入才会真正可检索，否则它带着 ready 状态永远查不到。
      return { action: "index", note: "识别后正文没有变化" };
    }
  }
  const patch = {
    pages: doc.pages,
    parsed: true as const,
    parse: { format: doc.format, warnings: doc.warnings, meta: doc.meta },
  };
  const written = await deps.pages.persistExtracted(pageId, page.revision, patch);
  if (!written) {
    // 编辑者已改写页面：重读一次再试，仍失败则放弃本次抽取（下一次重建会补上）。
    const again = await deps.prisma.page.findUnique({ where: { id: pageId }, select: { revision: true } });
    if (again) await deps.pages.persistExtracted(pageId, again.revision, patch);
  }
  return { action: "index" };
}

/**
 * 摄取任务对账：
 * - 嵌入恢复后把 paused 任务重新入队（自动续跑，无需人工）；
 * - 兜底重放滞留的 queued（Redis 重启/丢队列时不至于悬挂）；
 * - 回收 Worker 崩溃后停在 parsing/chunking/embedding 的孤儿行（15 分钟无进展）。
 * 入队带 jobId + attempt，重复重放被去重键吞掉，崩溃回收因 attempt 变化而放行。
 */
async function reconcile(deps: Deps, log: (msg: string) => void): Promise<void> {
  const rows: ReplayRow[] = [];

  const stuck = await deps.prisma.$queryRaw<ReplayRow[]>`
    SELECT id, page_id, kind, attempts FROM ingestion_jobs
     WHERE status IN ('queued','indexing') AND updated_at < now() - interval '2 minutes'`;
  rows.push(...stuck);

  const orphans = await deps.prisma.$queryRaw<ReplayRow[]>`
    SELECT id, page_id, kind, attempts FROM ingestion_jobs
     WHERE status IN ('parsing','chunking','embedding') AND updated_at < now() - interval '15 minutes'`;
  for (const o of orphans) {
    await deps.prisma.$executeRaw`UPDATE ingestion_jobs SET status = 'queued', updated_at = now() WHERE id = ${o.id}::uuid`;
    rows.push(o);
  }
  if (orphans.length) log(`回收 ${orphans.length} 个解析孤儿任务`);

  const pausedRows = await deps.prisma.$queryRaw<{ id: string; page_id: string; kind: string; attempts: number }[]>`
    SELECT id, page_id, kind, attempts FROM ingestion_jobs WHERE status = 'paused'`;
  if (pausedRows.length && (await embedHealthy(deps.gateway))) {
    rows.push(...pausedRows);
    for (const row of pausedRows) {
      await deps.prisma.$executeRaw`
        UPDATE ingestion_jobs SET status = 'queued', error_code = NULL, updated_at = now()
         WHERE id = ${row.id}::uuid AND status = 'paused'`;
    }
  } else if (pausedRows.length) {
    log(`嵌入仍不可用，${pausedRows.length} 个 paused 任务等待恢复`);
  }

  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.page_id)) continue;
    seen.add(r.page_id);
    await deps.enqueueReplay(r);
  }
  if (seen.size) log(`对账重放 ${seen.size} 个任务`);
}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ["log", "warn", "error"],
  });
  const indexing = app.get(IndexingService);
  const prisma = app.get(PrismaService);
  const producer = app.get(IngestProducer);
  const jobs = app.get(JobsService);
  const pages = app.get(PagesService);
  const parser = app.get(ParserService);
  const imageOcr = app.get(ImageOcrService);
  const storage = app.get<StoragePort>(STORAGE);
  const gateway = app.get(ModelGatewayService);
  const settings = app.get(SettingsService);
  const graph = app.get(GraphService);
  const knowledge = app.get(KnowledgeService);
  const topics = app.get(TopicService);
  const backupExec = app.get(BackupExecutor);
  const retention = app.get(RetentionService);
  const uploadSessions = app.get(UploadSessionService);
  const connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });

  const deps: Deps = {
    prisma,
    indexing,
    jobs,
    pages,
    parser,
    imageOcr,
    storage,
    gateway,
    settings,
    graph,
    knowledge,
    enqueueReplay: async (r) => {
      await producer.enqueue({ pageId: r.page_id, jobId: r.id, kind: r.kind as IngestJobData["kind"], attempt: r.attempts });
    },
  };

  const worker = new Worker(
    INGEST_QUEUE,
    async (job) => {
      const data = job.data as IngestJobData;
      if (!data.jobId) {
        console.warn(`[kh-worker] 跳过无 jobId 的旧载荷 page=${data.pageId}`);
        return;
      }
      // 原子领取：已被领取/已取消/已终态的任务在此止步，重复投递不会重复解析。
      const claimed = await jobs.claim(data.jobId);
      if (!claimed) {
        console.log(`[kh-worker] skip job=${data.jobId}（非 queued 状态）`);
        return;
      }
      const { pageId } = claimed;
      let out: ExtractResult;
      try {
        out = await extractPage(deps, pageId, claimed);
      } catch (err) {
        if (err instanceof ParseTerminalError || err instanceof CrawlTerminalError) {
          if (err instanceof CrawlTerminalError) {
            await deps.pages.markClipFailed(pageId, err.code, err.message).catch(() => undefined);
          }
          await indexing.markJobFailed(pageId, job.attemptsMade, err.message, err.code);
          console.warn(`[kh-worker] 解析终端错误 page=${pageId} code=${err.code}: ${err.message}`);
          return; // 终端错误不再消耗重试（重试也不会变好）
        }
        throw err;
      }
      if (out.action === "empty") {
        await indexing.markJobFailed(pageId, job.attemptsMade, out.message, out.code);
        console.warn(`[kh-worker] 人工识别空结果 page=${pageId} code=${out.code}`);
        return;
      }
      await jobs.markStage(data.jobId, "indexing", "parsing");
      const r = await indexing.indexPage(pageId, { embedModel: data.embedModel });
      await indexing.markJobsReady(pageId);
      // 图谱增量跟随索引翻转；失败只记日志（GraphService 内部吞错），不影响任务结果。
      await deps.graph.onPageIndexed(pageId);
      // 人工识别的结论只补在任务上：正文没变化也要把索引跑完，所以这句话必须在 ready 之后写。
      if (out.action === "index" && out.note) await jobs.annotateJob(data.jobId, out.note);
      console.log(
        `[kh-worker] indexed page=${pageId} v=${r.indexVersion} chunks=${r.chunks} embedded=${r.embedded} model=${r.model}${out.note ? ` note=${out.note}` : ""}`,
      );
    },
    { connection, concurrency: 1, settings: { backoffStrategy: (attemptsMade) => BACKOFF_MS[attemptsMade - 1] ?? 120000 } },
  );
  worker.on("failed", (job, err) => {
    const data = job?.data as IngestJobData | undefined;
    const pageId = data?.pageId as string | undefined;
    const attempts = job?.opts.attempts ?? 1;
    const terminal = !!job && job.attemptsMade >= attempts;
    const unavailable = IndexingService.isUnavailableError(err);
    if (pageId && unavailable) {
      indexing.markJobsPaused(pageId, err.message).catch(() => undefined);
      console.warn(`[kh-worker] 嵌入不可用，page=${pageId} 置 paused（不计失败）attempt=${job?.attemptsMade}: ${err.message}`);
      return;
    }
    console.error(`[kh-worker] FAILED page=${pageId} attempt=${job?.attemptsMade}: ${err.message}`);
    if (!pageId) return;
    if (terminal) {
      const code = err instanceof GateError ? err.code : "INDEX_FAILED";
      indexing.markJobFailed(pageId, job!.attemptsMade, err.message, code).catch(() => undefined);
      // 剪藏页重试耗尽同样要退出「抓取中」（SQL 只对 webclip 生效，其它页不受影响）。
      deps.pages.markClipFailed(pageId, code, err.message).catch(() => undefined);
    } else if (data?.jobId) {
      // 交回 queued，下一次退避才能重新领取（否则行停在 parsing 会被跳过）。
      jobs.releaseForRetry(data.jobId).catch(() => undefined);
    }
  });

  const knowledgeWorker = new Worker(
    KNOWLEDGE_QUEUE,
    async (job) => knowledge.process(job.data as KnowledgeJobData),
    { connection, concurrency: 1 },
  );
  knowledgeWorker.on("failed", (job, err) => {
    console.error(`[kh-worker] knowledge FAILED run=${job?.data.runId ?? "?"} attempt=${job?.attemptsMade ?? 0}: ${err.message}`);
  });

  const topicsWorker = new Worker(
    TOPICS_QUEUE,
    async (job) => topics.process(job.data as TopicJobData),
    { connection, concurrency: 1 },
  );
  topicsWorker.on("failed", (job, err) => {
    console.error(`[kh-worker] topics FAILED space=${job?.data.spaceId ?? "?"} batch=${job?.data.batch ?? "?"}: ${err.message}`);
  });

  // 启动快照仅用于日志排障；每次尝试仍逐任务 resolve（不得据此运行）。
  const backupConnection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  const backupWorker = new Worker(
    BACKUP_QUEUE,
    async (job) => backupExec.run(job.data as BackupJobData),
    { connection: backupConnection, concurrency: 1 },
  );
  backupWorker.on("failed", (job, err) => {
    console.error(`[kh-worker] backup FAILED ${job?.data?.backupId ?? "?"}: ${err.message}`);
  });

  // 启动快照仅用于日志排障；每次尝试仍逐任务 resolve（不得据此运行）。
  const startup = await gateway.resolve("global", "", "embedding").catch(() => null);
  console.log(
    `[kh-worker] consuming '${INGEST_QUEUE}' from ${env.redisUrl} embed=${startup?.baseUrl ?? "unresolved"} model=${startup?.model ?? "unresolved"} (startup snapshot) parser=${env.parser.python || ".venv-parser"} backup='${BACKUP_QUEUE}' knowledge='${KNOWLEDGE_QUEUE}' topics='${TOPICS_QUEUE}' → ${env.backup.dir}`,
  );
  // 启动先对账一次，随后周期扫描；Redis 抖动或嵌入停机都不会留下悬挂任务。
  const sweeper = createReconcileSweeper(async () => {
    await reconcile(deps, (m) => console.log(`[kh-worker] ${m}`));
    await knowledge.reconcile();
    await topics.reconcile();
  });
  sweeper.start();
  await sweeper.run();

  // 6.8 保留期清理：启动 1 分钟后首跑，此后每 24h；retention.days 每次现读设置。
  const runRetention = () =>
    retention
      .purge()
      .then((r) => {
        if (r.candidates) console.log(`[kh-worker] 保留期清理 ${JSON.stringify(r)}`);
      })
      .catch((err) => console.warn(`[kh-worker] 保留期清理失败: ${String(err)}`));
  const retentionWarmup = setTimeout(runRetention, env.retention.warmupMs);
  retentionWarmup.unref?.();
  const retentionTimer = setInterval(runRetention, env.retention.sweepMs);
  retentionTimer.unref?.();

  // A.4 上传会话清扫：过期 init 中止回收、卡死 completing 回置 init、终态残留临时键删除。
  const runUploadSweep = () =>
    uploadSessions
      .sweep()
      .then((r) => {
        if (r.expired || r.completingReset || r.tempCleaned)
          console.log(`[kh-worker] 上传会话清扫 ${JSON.stringify(r)}`);
      })
      .catch((err) => console.warn(`[kh-worker] 上传会话清扫失败: ${String(err)}`));
  const uploadWarmup = setTimeout(runUploadSweep, env.upload.sweepWarmupMs);
  uploadWarmup.unref?.();
  const uploadTimer = setInterval(runUploadSweep, env.upload.sweepMs);
  uploadTimer.unref?.();

  const shutdown = async () => {
    sweeper.stop();
    await sweeper.idle();
    clearTimeout(retentionWarmup);
    clearInterval(retentionTimer);
    clearTimeout(uploadWarmup);
    clearInterval(uploadTimer);
    await Promise.all([worker.close(), knowledgeWorker.close(), topicsWorker.close(), backupWorker.close(), backupConnection.quit()]);
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("[kh-worker] 启动失败", err);
  process.exit(1);
});
