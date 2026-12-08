import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { clampLimit, decodeCursor, encodeCursor, envelope, filtersHash } from "../common/cursor";

export type NotifyPayload = Record<string, unknown>;

const HEALTH_DEDUPE_MS = 30 * 60 * 1000;

@Injectable()
export class NotificationsService {
  private readonly log = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async notify(userIds: string | string[], type: string, payload: NotifyPayload): Promise<void> {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean))];
    if (ids.length === 0) return;
    await this.prisma.notification.createMany({
      data: ids.map((userId) => ({
        id: uuidv7(),
        userId,
        type,
        payload: payload as Prisma.InputJsonValue,
      })),
    });
  }

  async notifySystemAdmins(type: string, payload: NotifyPayload, exceptUserId?: string): Promise<void> {
    const admins = await this.prisma.user.findMany({
      where: { isSystemAdmin: true, ...(exceptUserId ? { id: { not: exceptUserId } } : {}) },
      select: { id: true },
    });
    await this.notify(
      admins.map((a) => a.id),
      type,
      payload,
    );
  }

  async list(userId: string, opts: { limit?: number; unread?: boolean; cursor?: string } = {}) {
    const limit = clampLimit(opts.limit);
    const f = filtersHash({ unread: !!opts.unread });
    const expect = { u: userId, f, s: "notifications", d: "desc" } as const;
    const k = opts.cursor ? decodeCursor(opts.cursor, expect, ["createdAt", "id"]) : null;
    const where: Record<string, unknown> = { userId, ...(opts.unread ? { readAt: null } : {}) };
    if (k) {
      const at = new Date(String(k.createdAt));
      if (Number.isNaN(at.getTime())) {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "游标无效或已失效" });
      }
      where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: String(k.id) } }];
    }
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        select: { id: true, type: true, payload: true, readAt: true, createdAt: true },
      }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return {
      ...envelope(rows, limit, (last) =>
        encodeCursor({ ...expect, k: { createdAt: last.createdAt.toISOString(), id: last.id } }),
      ),
      unread,
    };
  }

  async markRead(userId: string, id: string) {
    const row = await this.prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
    if (!row) throw new NotFoundException({ code: "NOT_FOUND", message: "通知不存在" });
    await this.prisma.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt: new Date() },
    });
    return { ok: true };
  }

  /** 健康异常按签名去重：同一组告警 30 分钟内只留一条，避免看板轮询刷屏。 */
  async notifyHealth(warnings: string[]): Promise<void> {
    if (warnings.length === 0) return;
    const signature = warnings.join("|");
    const recent = await this.prisma.notification.findFirst({
      where: {
        type: "health.warn",
        createdAt: { gt: new Date(Date.now() - HEALTH_DEDUPE_MS) },
        payload: { path: ["signature"], equals: signature },
      },
      select: { id: true },
    });
    if (recent) return;
    try {
      await this.notifySystemAdmins("health.warn", { signature, warnings, at: new Date().toISOString() });
    } catch (err) {
      this.log.warn(`健康异常通知写入失败：${String(err)}`);
    }
  }
}