import { Injectable } from "@nestjs/common";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { KNOWLEDGE_QUEUE, type KnowledgeJobData } from "@kh/shared";
import { env } from "../config/env";

@Injectable()
export class KnowledgeProducer {
  private readonly connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  private readonly queue = new Queue(KNOWLEDGE_QUEUE, { connection: this.connection });

  async enqueue(data: KnowledgeJobData): Promise<void> {
    await this.queue.add("extract", data, {
      jobId: `${data.runId}-${data.attempt}`,
      attempts: 2,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
  }

  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts("waiting", "active", "failed", "delayed", "completed");
  }
}
