import { Injectable } from "@nestjs/common";
import { stat, statfs } from "node:fs/promises";
import { resolve } from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { IngestProducer } from "../queue/ingest.producer";
import { env } from "../config/env";
import { NotificationsService } from "../notifications/notifications.service";

const PROBE_TIMEOUT_MS = 3000;
const QUEUE_BACKLOG_WARN = 50;

type Check = { ok: boolean; ms?: number; [key: string]: unknown };

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: IngestProducer,
    private readonly notifications: NotificationsService,
  ) {}

  /** 公开健康：只报本机关键依赖，不暴露地址与队列细节。 */
  async publicChecks(): Promise<{ status: string; ts: string; checks: Record<string, Check> }> {
    const checks = {
      db: await this.db(),
      redis: await this.redis(),
      storage: await this.storage(),
    };
    return { status: this.aggregate(checks), ts: new Date().toISOString(), checks };
  }

  /** 维护模式健康看板：依赖连通性 + 队列积压（F-33）。 */
  async adminChecks(): Promise<{ status: string; ts: string; uptimeSec: number; warnings: string[]; checks: Record<string, unknown> }> {
    const [db, redis, storage, chat, embed, queue] = await Promise.all([
      this.db(),
      this.redis(),
      this.storage(),
      this.probe("chat", env.chat.baseUrl),
      this.probe("embed", env.embed.baseUrl),
      this.queueCounts(),
    ]);

    const checks = { db, redis, storage, chat, embed, queue };
    const warnings: string[] = [];
    if (!db.ok) warnings.push("数据库不可用");
    if (!redis.ok) warnings.push("Redis 不可用，异步任务暂停");
    if (!chat.ok) warnings.push("对话模型 8080 不可达");
    if (!embed.ok) warnings.push("嵌入服务 8081 不可达，索引将进入 paused");
    if (queue.backlog > QUEUE_BACKLOG_WARN) warnings.push(`摄取队列积压 ${queue.backlog}（阈值 ${QUEUE_BACKLOG_WARN}）`);
    if (warnings.length > 0) await this.notifications.notifyHealth(warnings);

    return {
      status: this.aggregate(checks),
      ts: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      warnings,
      checks,
    };
  }

  private aggregate(checks: Record<string, { ok: boolean }>): string {
    if (!checks["db"]?.ok) return "down";
    return Object.values(checks).every((c) => c.ok) ? "ok" : "degraded";
  }

  private async db(): Promise<Check> {
    const started = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { ok: true, ms: Date.now() - started };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
  }

  private async redis(): Promise<Check> {
    try {
      return { ok: true, ms: await this.queue.ping() };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
  }

  /** 对象存储：fs 驱动看磁盘余量；S3/minio 驱动没有本地目录，报端点与桶。 */
  private async storage(): Promise<Check> {
    if (env.storage.driver !== "fs") {
      return { ok: true, driver: env.storage.driver, endpoint: env.minio.endpoint, bucket: env.minio.bucket };
    }
    const root = resolve(env.storage.fsRoot);
    try {
      const info = await stat(root);
      const fsStat = await statfs(root);
      return {
        ok: true,
        driver: env.storage.driver,
        root,
        exists: info.isDirectory(),
        freeBytes: Number(fsStat.bavail) * Number(fsStat.bsize),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // 首次上传前目录可能尚未创建，不算故障。
        return { ok: true, driver: env.storage.driver, root, exists: false };
      }
      return { ok: false, driver: env.storage.driver, error: errText(err) };
    }
  }

  private async probe(name: "chat" | "embed", baseUrl: string): Promise<Check> {
    const started = Date.now();
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false, name, status: res.status, ms: Date.now() - started };
      const body = (await res.json().catch(() => ({}))) as { data?: unknown[] };
      return { ok: true, name, models: Array.isArray(body.data) ? body.data.length : undefined, ms: Date.now() - started };
    } catch (err) {
      return { ok: false, name, error: errText(err) };
    }
  }

  private async queueCounts(): Promise<{ ok: boolean; counts: Record<string, number>; backlog: number; error?: string }> {
    try {
      const counts = await this.queue.counts();
      return { ok: true, counts, backlog: (counts.waiting ?? 0) + (counts.delayed ?? 0) };
    } catch (err) {
      return { ok: false, counts: {}, backlog: 0, error: errText(err) };
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}