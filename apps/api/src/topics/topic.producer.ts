import { Injectable } from "@nestjs/common";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { TOPICS_QUEUE, type TopicJobData } from "@kh/shared";
import { env } from "../config/env";

@Injectable()
export class TopicProducer {
  private readonly connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  private readonly queue = new Queue(TOPICS_QUEUE, { connection: this.connection });

  /** attempts=1：重试不由 BullMQ 管，交给脏行的 attempts/next_attempt_at（见 TopicService.reconcile）。 */
  async enqueue(data: TopicJobData): Promise<void> {
    await this.queue.add("extract", data, {
      // jobId 必须每次派发唯一：旧作业（completed/failed）的 key 还被 removeOnComplete/removeOnFail 留着，
      // 同名再 add 只会回吐旧作业、不建新作业，而脏行此时已烧掉一次 attempts 并锁 30 分钟。
      jobId: `${data.spaceId}-${data.batch}-${data.pageIds[0] ?? "empty"}-${Date.now()}`,
      attempts: 1,
      removeOnComplete: 100,
      removeOnFail: 200,
    });
  }

  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts("waiting", "active", "failed", "delayed", "completed");
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.connection.quit();
  }
}
