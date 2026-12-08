import { CanActivate, ExecutionContext, HttpException, Injectable, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import IORedis from "ioredis";
import type { Request, Response } from "express";
import { env } from "../../config/env";

const WINDOW_SECONDS = 60;
const MAX_ATTEMPTS = 5;
const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return {count, redis.call('TTL', KEYS[1])}
`;

@Injectable()
export class LoginRateLimitGuard implements CanActivate, OnModuleDestroy {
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
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
    try {
      const result = await this.redis.eval(SCRIPT, 1, `kh:login-rate:${ip}`, WINDOW_SECONDS);
      const [count, ttl] = result as [number, number];
      if (count > MAX_ATTEMPTS) {
        res.setHeader("Retry-After", String(Math.max(1, ttl)));
        throw new HttpException(
          { code: "RATE_LIMITED", message: "登录尝试过于频繁，请稍后重试" },
          429,
        );
      }
      return true;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException("登录限流服务暂不可用");
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.redis.disconnect();
  }
}
