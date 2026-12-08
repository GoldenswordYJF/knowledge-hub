import { Injectable, Logger } from "@nestjs/common";
import IORedis from "ioredis";
import { env } from "../config/env";

const TTL_SECONDS = 24 * 60 * 60;
const KEY_SHAPE = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Idempotency-Key 去重（接口设计 5.1：上传初始化 24 小时内去重）。
 * Redis 只是加速层：命中即复用首次结果，缺失或不可用则照常处理，
 * 真正的重复字节仍由 objects.sha256 唯一约束兜住。
 */
@Injectable()
export class IdempotencyStore {
  private readonly log = new Logger(IdempotencyStore.name);
  private redis?: IORedis;

  async lookup<T>(spaceId: string, key?: string): Promise<T | null> {
    if (!this.usable(key)) return null;
    try {
      const raw = await this.client().get(this.redisKey(spaceId, key!));
      return raw ? (JSON.parse(raw) as T) : null;
    } catch (err) {
      this.log.warn(`幂等查询失败，按首次请求处理：${String(err)}`);
      return null;
    }
  }

  async remember<T>(spaceId: string, key: string | undefined, value: T): Promise<void> {
    if (!this.usable(key)) return;
    try {
      await this.client().set(this.redisKey(spaceId, key!), JSON.stringify(value), "EX", TTL_SECONDS);
    } catch (err) {
      this.log.warn(`幂等记录失败（不影响本次上传）：${String(err)}`);
    }
  }

  private usable(key?: string): boolean {
    return !!key && KEY_SHAPE.test(key);
  }

  private redisKey(spaceId: string, key: string): string {
    return `kh:idem:upload:${spaceId}:${key}`;
  }

  /** 惰性连接：Redis 不可达时快速失败，不阻塞上传请求。 */
  private client(): IORedis {
    if (!this.redis) {
      this.redis = new IORedis(env.redisUrl, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        commandTimeout: 1000,
        retryStrategy: () => null,
        lazyConnect: true,
      });
      this.redis.on("error", (err: Error) => this.log.debug(`幂等 Redis 错误: ${err.message}`));
    }
    if (this.redis.status === "end") void this.redis.connect().catch(() => undefined);
    return this.redis;
  }
}
