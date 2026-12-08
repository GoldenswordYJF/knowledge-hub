import { CanActivate, ExecutionContext, HttpException, Injectable, OnModuleDestroy } from "@nestjs/common";
import IORedis from "ioredis";
import type { Response } from "express";
import { env } from "../../config/env";
import type { KhRequest } from "../request-context";

// 通用滑动窗口限流（M2-A A.1）：ZSET 存请求时间戳，窗口外剔除后计数。
// 与登录限流（固定窗口、Redis 故障 fail-closed 503）不同，本守卫 best-effort：
// Redis 不可用即放行——AI/上传不得因限流组件故障而整体不可用（对齐 IdempotencyStore 先例）。
const SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)
redis.call('ZADD', KEYS[1], now, ARGV[3])
local count = redis.call('ZCARD', KEYS[1])
redis.call('PEXPIRE', KEYS[1], window)
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {count, oldest[2] or tostring(now)}
`;

export function RateLimitGuard(opts: { name: string; max: number; windowSeconds: number; keyBy?: "user" | "ip" }) {
  @Injectable()
  class Guard implements CanActivate, OnModuleDestroy {
    private readonly redis = new IORedis(env.redisUrl, {
      lazyConnect: true,
      connectTimeout: 500,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });

    constructor() {
      this.redis.on("error", () => undefined);
    }

    async canActivate(ctx: ExecutionContext): Promise<boolean> {
      const req = ctx.switchToHttp().getRequest<KhRequest>();
      const res = ctx.switchToHttp().getResponse<Response>();
      const key =
        opts.keyBy === "ip"
          ? req.ip ?? req.socket.remoteAddress ?? "unknown"
          : req.user?.id ?? req.ip ?? "unknown";
      const now = Date.now();
      const windowMs = opts.windowSeconds * 1000;
      try {
        const result = (await this.redis.eval(
          SCRIPT,
          1,
          `kh:rate:${opts.name}:${key}`,
          now,
          windowMs,
          `${now}-${Math.random().toString(36).slice(2)}`,
        )) as [number, string];
        const [count, oldest] = result;
        if (count > opts.max) {
          const retry = Math.max(1, Math.ceil((windowMs - (now - Number(oldest))) / 1000));
          res.setHeader("Retry-After", String(retry));
          throw new HttpException({ code: "RATE_LIMITED", message: "请求过于频繁，请稍后重试" }, 429);
        }
        return true;
      } catch (error) {
        if (error instanceof HttpException) throw error;
        return true;
      }
    }

    async onModuleDestroy(): Promise<void> {
      this.redis.disconnect();
    }
  }
  return Guard;
}