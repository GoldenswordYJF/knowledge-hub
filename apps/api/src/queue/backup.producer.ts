import { Injectable } from "@nestjs/common";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { BACKUP_QUEUE, type BackupJobData } from "@kh/shared";
import { env } from "../config/env";

/** 备份入队：backupId 即幂等键，重复投递不会产生第二份作业。 */
@Injectable()
export class BackupProducer {
  private readonly connection: IORedis;
  private readonly queue: Queue;

  constructor() {
    this.connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue(BACKUP_QUEUE, { connection: this.connection });
  }

  async enqueue(data: BackupJobData): Promise<void> {
    await this.queue.add("backup", data, {
      jobId: data.backupId,
      attempts: 1,
      removeOnComplete: 50,
      removeOnFail: 50,
    });
  }
}