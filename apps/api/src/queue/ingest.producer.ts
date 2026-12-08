import { Injectable } from "@nestjs/common";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { INGEST_QUEUE, type IngestJobData } from "@kh/shared";
import { env } from "../config/env";

@Injectable()
export class IngestProducer {
  private readonly connection: IORedis;
  private readonly queue: Queue;

  constructor() {
    this.connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue(INGEST_QUEUE, { connection: this.connection });
  }

  /**
   * 入队带去重键：同一（任务行, 类型, 嵌入模型, 已试次数）在 15 分钟内只投一次，
   * 因此对账循环反复重放滞留任务不会造成重复解析；任务行被复用且 attempts 递增后
   * 键自然变化，崩溃丢单也能自愈，无需人工清理旧键。
   */
  async enqueue(data: IngestJobData): Promise<void> {
    const deduplication = {
      id: `${data.jobId ?? data.pageId}:${data.kind ?? "note"}:${data.embedModel ?? ""}:${data.attempt ?? 0}`,
      ttl: 900_000,
    };
    await this.queue.add("index", data, {
      deduplication,
      removeOnComplete: 100,
      removeOnFail: 200,
      // 首次 + 3 次重试（退避节奏由 Worker 的 backoffStrategy 给出 5s/30s/120s）。
      attempts: 4,
      backoff: { type: "custom" },
    });
  }

  /** 健康检查：Redis 存活与延迟；超时按不可用处理，不拖垮 /admin/health。 */
  async ping(timeoutMs = 2000): Promise<number> {
    const started = Date.now();
    await withTimeout(this.connection.ping(), timeoutMs, "redis ping timeout");
    return Date.now() - started;
  }

  /** 队列积压快照（waiting+delayed 即待消费量）。 */
  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts("waiting", "active", "failed", "delayed", "completed");
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
