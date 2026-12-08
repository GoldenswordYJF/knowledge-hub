import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import IORedis from "ioredis";
import type { Response } from "express";
import { env } from "../config/env";

/** 缓冲事件：id 为流内单调 16 位 hex；年龄以条目 ts 为权威，键 TTL 仅作兜底回收。 */
export interface SseEvent {
  id: string;
  event: string;
  data: unknown;
  ts: number;
}

interface Listener {
  write(ev: SseEvent): void;
  close(): void;
}

export interface LiveStream {
  streamId: string;
  userId: string;
  sessionId: string;
  assistantId: string;
  ctrl: AbortController;
  seq: number;
  ended: boolean;
  cancelled: boolean;
  /** Redis 缓冲写失败即置 false：流不断，但同键重连按 410 处理（评审 F3）。 */
  resumable: boolean;
  listeners: Set<Listener>;
  /** Redis append 串行链：onDelta 同步触发，LPUSH 顺序必须与事件序一致。 */
  chain: Promise<void>;
}

const WINDOW = 1000;
const TTL_SECONDS = 300;
const MAX_AGE_MS = 5 * 60_000;

/**
 * SSE 生成与发送解耦（M2-A A.3，契约 04 §5.7 弱网契约）：
 * 事件先入 Redis 有界缓冲（LPUSH+LTRIM 0 999，每次 append 滑动续期 300s），
 * 再扇出到在线连接；bearer 断连只摘连接不 abort，重连按 Last-Event-ID 补发。
 * Redis 全程 best-effort（对照 IdempotencyStore 先例）：故障不断流、不 5xx。
 */
@Injectable()
export class AiStreamService implements OnModuleDestroy {
  private readonly log = new Logger(AiStreamService.name);
  private readonly streams = new Map<string, LiveStream>();
  private redis?: IORedis;

  begin(opts: { streamId: string; userId: string; sessionId: string; assistantId: string }): LiveStream {
    const stream: LiveStream = {
      ...opts,
      ctrl: new AbortController(),
      seq: 0,
      ended: false,
      cancelled: false,
      resumable: true,
      listeners: new Set(),
      chain: Promise.resolve(),
    };
    this.streams.set(opts.streamId, stream);
    return stream;
  }

  get(streamId: string): LiveStream | undefined {
    return this.streams.get(streamId);
  }

  /** 分配 id/ts → 同步扇出 → 串行入缓冲。返回后事件可能尚未落 Redis（链上排队）。 */
  emit(stream: LiveStream, event: string, data: unknown): void {
    stream.seq += 1;
    const ev: SseEvent = {
      id: stream.seq.toString(16).padStart(16, "0"),
      event,
      data,
      ts: Date.now(),
    };
    for (const l of stream.listeners) l.write(ev);
    stream.chain = stream.chain.then(async () => {
      try {
        const r = this.client();
        const key = `kh:sse:${stream.streamId}`;
        await r.lpush(key, JSON.stringify(ev));
        await r.ltrim(key, 0, WINDOW - 1);
        await r.expire(key, TTL_SECONDS);
        await r.expire(`kh:sse:meta:${stream.streamId}`, TTL_SECONDS);
      } catch (err) {
        if (stream.resumable) {
          stream.resumable = false;
          this.log.warn(`SSE 缓冲写失败，流 ${stream.streamId} 转不可续传: ${String(err)}`);
        }
      }
    });
  }

  /** 挂接在线连接：逐事件写裸 SSE；done/error 即收口。返回摘除函数。 */
  attach(stream: LiveStream, res: Response): () => void {
    const listener: Listener = {
      write(ev) {
        if (res.writableEnded) return;
        res.write(`id: ${ev.id}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        if (ev.event === "done" || ev.event === "error") {
          if (!res.writableEnded) res.end();
        }
      },
      close() {
        if (!res.writableEnded) res.end();
      },
    };
    stream.listeners.add(listener);
    return () => stream.listeners.delete(listener);
  }

  /** 生成终结：等缓冲链排空（done 已落 Redis）再关在线连接、清注册表。 */
  async end(stream: LiveStream): Promise<void> {
    stream.ended = true;
    await stream.chain.catch(() => undefined);
    for (const l of stream.listeners) l.close();
    stream.listeners.clear();
    this.streams.delete(stream.streamId);
  }

  /**
   * 补发窗口校验：返回需补发事件（旧→新）；null=410 STREAM_EXPIRED。
   * 无 Last-Event-ID 从缓冲头补发（meta 前崩溃场景，评审#20）；
   * Last-Event-ID 被挤出 1000 条窗或所需事件年龄超 5min → null。
   */
  async replay(streamId: string, lastEventId?: string): Promise<SseEvent[] | null> {
    let raw: string[];
    try {
      raw = await this.client().lrange(`kh:sse:${streamId}`, 0, -1);
    } catch {
      return null;
    }
    if (raw.length === 0) return null;
    let events: SseEvent[];
    try {
      events = raw.map((r) => JSON.parse(r) as SseEvent).reverse();
    } catch {
      return null;
    }
    let start = 0;
    if (lastEventId) {
      const idx = events.findIndex((e) => e.id === lastEventId);
      if (idx === -1) return null;
      start = idx + 1;
    }
    const needed = events.slice(start);
    const now = Date.now();
    if (needed.some((e) => now - e.ts > MAX_AGE_MS)) return null;
    return needed;
  }

  /** 显式取消：先落旗标（persist 前取消靠它），再 abort、清缓冲（取消后不再补发）。 */
  async cancel(streamId: string): Promise<void> {
    try {
      await this.client().set(`kh:sse:meta:${streamId}`, "cancelled", "EX", TTL_SECONDS);
    } catch (err) {
      this.log.warn(`取消旗标写失败，退化为进程内 abort: ${String(err)}`);
    }
    const stream = this.streams.get(streamId);
    if (stream) {
      stream.cancelled = true;
      stream.ctrl.abort();
    }
    try {
      await this.client().del(`kh:sse:${streamId}`);
    } catch {
      // Redis 不可用时缓冲本就不可读，重连自然 410。
    }
  }

  /** persist 事务读旗标：进程内 cancelled 或 Redis 旗标任一成立即记 cancelled_at。 */
  async wasCancelled(streamId: string): Promise<boolean> {
    if (this.streams.get(streamId)?.cancelled) return true;
    try {
      return (await this.client().get(`kh:sse:meta:${streamId}`)) === "cancelled";
    } catch {
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
  }

  /** 惰性连接：Redis 不可达快速失败，不阻塞生成/发送。 */
  private client(): IORedis {
    if (!this.redis) {
      this.redis = new IORedis(env.redisUrl, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        commandTimeout: 1000,
        retryStrategy: () => null,
        lazyConnect: true,
      });
      this.redis.on("error", (err: Error) => this.log.debug(`SSE Redis 错误: ${err.message}`));
    }
    if (this.redis.status === "end") void this.redis.connect().catch(() => undefined);
    return this.redis;
  }
}