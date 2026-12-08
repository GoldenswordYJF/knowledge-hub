import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { providerIsCloud } from "../model/cloud";
import type { AuthUser } from "../common/auth-context";
import { CLOUD_PURPOSES, type CreateApprovalDto } from "./approvals.dto";

type CloudPayload = { providerId: string; model: string; purposes: string[]; note?: string };
type StoredPayload = CloudPayload & Record<string, unknown>;

const SWEEP_MS = 5 * 60 * 1000;
const DEFAULT_VALID_DAYS = 90;

function fail(code: string, message: string, details?: unknown): never {
  throw new BadRequestException({ code, message, ...(details === undefined ? {} : { details }) });
}

function payloadOf(v: Prisma.JsonValue): StoredPayload {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as StoredPayload) : ({} as StoredPayload);
}

@Injectable()
export class ApprovalsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ApprovalsService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweepExpired(), SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async administeredSpaceIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.spaceMember.findMany({
      where: { userId, role: "admin", space: { archivedAt: null } },
      select: { spaceId: true },
    });
    return rows.map((r) => r.spaceId);
  }

  private async assertRequester(user: AuthUser, spaceId: string): Promise<void> {
    if (user.isSystemAdmin) return;
    const admins = await this.administeredSpaceIds(user.id);
    if (!admins.includes(spaceId)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "只有系统管理员或本空间管理员可以申请云端模型" });
    }
  }

  private assertCloudApprover(user: AuthUser): void {
    if (!user.isSystemAdmin) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "云端模型审批仅限系统管理员" });
    }
  }

  private async assertDecider(user: AuthUser, targetId: string | null): Promise<void> {
    if (user.isSystemAdmin) return;
    if (!targetId) throw new ForbiddenException({ code: "FORBIDDEN", message: "需要系统管理员审批" });
    const admins = await this.administeredSpaceIds(user.id);
    if (!admins.includes(targetId)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "需要系统管理员或本空间管理员审批" });
    }
  }

  private parseCloudPayload(raw: Record<string, unknown>): CloudPayload {
    const providerId = typeof raw.providerId === "string" ? raw.providerId : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    const purposesRaw = Array.isArray(raw.purposes) ? raw.purposes : [];
    const purposes = [...new Set(purposesRaw.filter((x): x is string => typeof x === "string"))];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(providerId)) {
      fail("VALIDATION_ERROR", "payload.providerId 必须是 UUID");
    }
    if (!model || model.length > 200) fail("VALIDATION_ERROR", "payload.model 必填且不超过 200 字");
    if (purposes.length === 0 || purposes.length > 4 || purposes.some((p) => !(CLOUD_PURPOSES as readonly string[]).includes(p))) {
      fail("VALIDATION_ERROR", `payload.purposes 必须是非空的 ${CLOUD_PURPOSES.join("/")} 子集`);
    }
    return {
      providerId,
      model,
      purposes,
      ...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note.trim().slice(0, 500) } : {}),
    };
  }

  async create(user: AuthUser, dto: CreateApprovalDto) {
    if (dto.type !== "cloud_model") {
      fail("APPROVAL_TYPE_UNSUPPORTED", "M1 仅开放云端模型审批");
    }
    if (dto.targetType !== undefined && dto.targetType !== "space") {
      fail("VALIDATION_ERROR", "cloud_model 的目标类型必须是 space");
    }
    const spaceId = dto.targetId;
    await this.assertRequester(user, spaceId);
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, archivedAt: null },
      select: { id: true, name: true },
    });
    if (!space) throw new NotFoundException({ code: "NOT_FOUND", message: "空间不存在" });

    const payload = this.parseCloudPayload(dto.payload);
    const provider = await this.prisma.modelProvider.findUnique({
      where: { id: payload.providerId },
      select: { id: true, name: true, kind: true, enabled: true, models: true },
    });
    if (!provider) throw new NotFoundException({ code: "NOT_FOUND", message: "Provider 不存在" });
    if (!["chat", "rerank"].includes(provider.kind)) fail("VALIDATION_ERROR", "云端审批只适用于 chat/rerank Provider");
    if (!provider.enabled) fail("MODEL_PROVIDER_DISABLED", "Provider 已停用");
    const listed = Array.isArray(provider.models) ? provider.models.filter((x): x is string => typeof x === "string") : [];
    if (listed.length > 0 && !listed.includes(payload.model)) {
      fail("VALIDATION_ERROR", `模型 ${payload.model} 不在 Provider 模型目录中`);
    }

    const days = dto.validDays ?? DEFAULT_VALID_DAYS;
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const id = uuidv7();
    const row = await this.prisma.approval.create({
      data: {
        id,
        type: "cloud_model",
        targetType: "space",
        targetId: spaceId,
        requestedBy: user.id,
        status: "pending",
        payload: payload as Prisma.InputJsonValue,
        comment: dto.comment?.trim() || null,
        expiresAt,
      },
    });
    this.log.log(`approval.requested id=${id} actor=${user.id} space=${spaceId} provider=${provider.id} model=${payload.model}`);

    const summary = `申请在「${space.name}」使用云端模型 ${provider.name}/${payload.model}`;
    await this.notifications.notifySystemAdmins(
      "approval.requested",
      {
        approvalId: id,
        type: "cloud_model",
        summary,
        spaceId,
        spaceName: space.name,
        providerId: provider.id,
        providerName: provider.name,
        model: payload.model,
        purposes: payload.purposes,
        requesterId: user.id,
        requesterName: user.name,
        expiresAt: expiresAt.toISOString(),
      },
      user.id,
    );
    return this.view(row, { spaceName: space.name, providerName: provider.name, requesterName: user.name });
  }

  async list(
    user: AuthUser,
    q: { status?: string; type?: string; mine?: boolean },
  ) {
    await this.sweepExpired();
    const where: Prisma.ApprovalWhereInput = {};
    if (q.status) where.status = q.status;
    if (q.type) where.type = q.type;
    if (q.mine) {
      where.requestedBy = user.id;
    } else if (!user.isSystemAdmin) {
      const spaces = await this.administeredSpaceIds(user.id);
      where.OR = [
        { requestedBy: user.id },
        ...(spaces.length ? [{ targetType: "space", targetId: { in: spaces } }] : []),
        { decidedBy: user.id },
      ];
    }
    const rows = await this.prisma.approval.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        requester: { select: { name: true, email: true } },
        decider: { select: { name: true, email: true } },
      },
    });
    const spaceIds = [...new Set(rows.map((r) => r.targetId).filter((x): x is string => !!x))];
    const providerIds = [...new Set(rows.map((r) => payloadOf(r.payload).providerId).filter((x): x is string => !!x))];
    const [spaces, providers] = await Promise.all([
      spaceIds.length
        ? this.prisma.space.findMany({ where: { id: { in: spaceIds } }, select: { id: true, name: true } })
        : [],
      providerIds.length
        ? this.prisma.modelProvider.findMany({ where: { id: { in: providerIds } }, select: { id: true, name: true } })
        : [],
    ]);
    const spaceNames = new Map(spaces.map((s) => [s.id, s.name]));
    const providerNames = new Map(providers.map((p) => [p.id, p.name]));
    return {
      items: rows.map((r) => {
        const payload = payloadOf(r.payload);
        return this.view(r, {
          spaceName: r.targetId ? spaceNames.get(r.targetId) : undefined,
          providerName: payload.providerId ? providerNames.get(payload.providerId) : undefined,
          requesterName: r.requester.name,
          requesterEmail: r.requester.email,
          deciderName: r.decider?.name,
        });
      }),
    };
  }

  async get(user: AuthUser, id: string) {
    const row = await this.findVisible(user, id);
    const payload = payloadOf(row.payload);
    const [space, provider] = await Promise.all([
      row.targetId ? this.prisma.space.findUnique({ where: { id: row.targetId }, select: { name: true } }) : null,
      payload.providerId
        ? this.prisma.modelProvider.findUnique({ where: { id: payload.providerId }, select: { name: true } })
        : null,
    ]);
    return this.view(row, {
      spaceName: space?.name,
      providerName: provider?.name,
      requesterName: row.requester.name,
      requesterEmail: row.requester.email,
      deciderName: row.decider?.name,
    });
  }

  private async findVisible(user: AuthUser, id: string) {
    const row = await this.prisma.approval.findUnique({
      where: { id },
      include: {
        requester: { select: { name: true, email: true } },
        decider: { select: { name: true, email: true } },
      },
    });
    if (!row) throw new NotFoundException({ code: "NOT_FOUND", message: "审批不存在" });
    if (user.isSystemAdmin || row.requestedBy === user.id || row.decidedBy === user.id) return row;
    if (row.targetType === "space" && row.targetId) {
      const admins = await this.administeredSpaceIds(user.id);
      if (admins.includes(row.targetId)) return row;
    }
    throw new ForbiddenException({ code: "FORBIDDEN", message: "无权查看该审批" });
  }

  private requirePending(row: { status: string; expiresAt: Date | null }): void {
    if (row.status !== "pending") {
      throw new ConflictException({ code: "APPROVAL_NOT_PENDING", message: `审批已是 ${row.status} 状态` });
    }
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException({ code: "APPROVAL_EXPIRED", message: "审批已过有效期" });
    }
  }

  async approve(user: AuthUser, id: string, comment?: string) {
    const row = await this.findVisible(user, id);
    this.assertCloudApprover(user);
    this.requirePending(row);
    const changed = await this.prisma.approval.updateMany({
      where: { id, status: "pending", updatedAt: row.updatedAt },
      data: { status: "approved", decidedBy: user.id, decidedAt: new Date(), comment: comment?.trim() || row.comment, updatedAt: new Date() },
    });
    if (changed.count !== 1) throw new ConflictException({ code: "APPROVAL_NOT_PENDING", message: "审批状态已变更" });
    const updated = { ...row, status: "approved" };
    const payload = payloadOf(updated.payload);
    this.log.log(`approval.approved id=${id} by=${user.id} space=${updated.targetId} provider=${payload.providerId} model=${payload.model}`);
    await this.notifications.notify(updated.requestedBy, "approval.approved", {
      approvalId: id,
      summary: this.summaryText(updated, payload, "已通过"),
      deciderName: user.name,
      comment: comment?.trim() || null,
    });
    return this.get(user, id);
  }

  async reject(user: AuthUser, id: string, comment: string) {
    const row = await this.findVisible(user, id);
    this.assertCloudApprover(user);
    this.requirePending(row);
    const changed = await this.prisma.approval.updateMany({
      where: { id, status: "pending", updatedAt: row.updatedAt },
      data: { status: "rejected", decidedBy: user.id, decidedAt: new Date(), comment: comment.trim(), updatedAt: new Date() },
    });
    if (changed.count !== 1) throw new ConflictException({ code: "APPROVAL_NOT_PENDING", message: "审批状态已变更" });
    const updated = { ...row, status: "rejected" };
    const payload = payloadOf(updated.payload);
    this.log.log(`approval.rejected id=${id} by=${user.id}`);
    await this.notifications.notify(updated.requestedBy, "approval.rejected", {
      approvalId: id,
      summary: this.summaryText(updated, payload, "已驳回"),
      deciderName: user.name,
      comment: comment.trim(),
    });
    return this.get(user, id);
  }

  async cancel(user: AuthUser, id: string, comment?: string) {
    const row = await this.findVisible(user, id);
    if (row.requestedBy !== user.id) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "只有申请人可以撤销申请" });
    }
    this.requirePending(row);
    const changed = await this.prisma.approval.updateMany({
      where: { id, status: "pending", updatedAt: row.updatedAt },
      data: {
        status: "cancelled",
        updatedAt: new Date(),
        ...(comment?.trim() ? { comment: comment.trim() } : {}),
      },
    });
    if (changed.count !== 1) throw new ConflictException({ code: "APPROVAL_NOT_PENDING", message: "审批状态已变更" });
    this.log.log(`approval.cancelled id=${id} by=${user.id}`);
    return this.get(user, id);
  }

  async revoke(user: AuthUser, id: string, comment?: string) {
    const row = await this.findVisible(user, id);
    await this.assertDecider(user, row.targetId);
    if (row.status !== "approved") {
      throw new ConflictException({ code: "APPROVAL_NOT_APPROVED", message: `只有已通过的审批可以撤销（当前 ${row.status}）` });
    }
    const changed = await this.prisma.approval.updateMany({
      where: { id, status: "approved", updatedAt: row.updatedAt },
      data: {
        status: "revoked",
        decidedAt: new Date(),
        updatedAt: new Date(),
        ...(comment?.trim() ? { comment: comment.trim() } : {}),
      },
    });
    if (changed.count !== 1) throw new ConflictException({ code: "APPROVAL_NOT_APPROVED", message: "审批状态已变更" });
    const updated = { ...row, status: "revoked" };
    const payload = payloadOf(updated.payload);
    this.log.log(`approval.revoked id=${id} by=${user.id}`);
    await this.notifications.notify(updated.requestedBy, "approval.revoked", {
      approvalId: id,
      summary: this.summaryText(updated, payload, "已被撤销"),
      deciderName: user.name,
      comment: comment?.trim() || null,
    });
    return this.get(user, id);
  }

  /** 到期自动 expired（设计 3.3.11）；定时器 + 每次读取兜底。 */
  async sweepExpired(): Promise<void> {
    const now = new Date();
    const rows = await this.prisma.approval.findMany({
      where: { status: { in: ["pending", "approved"] }, expiresAt: { lte: now } },
      select: { id: true, requestedBy: true, type: true, targetId: true, payload: true },
      take: 200,
    });
    if (rows.length === 0) return;
    const ids = rows.map((r) => r.id);
    await this.prisma.approval.updateMany({
      where: { id: { in: ids }, status: { in: ["pending", "approved"] }, expiresAt: { lte: now } },
      data: { status: "expired", updatedAt: now },
    });
    for (const r of rows) {
      await this.notifications.notify(r.requestedBy, "approval.expired", {
        approvalId: r.id,
        summary: "审批已到有效期，已自动失效",
      });
    }
    this.log.log(`approval.expired count=${rows.length}`);
  }

  /** 供申请表单使用：可申请的空间 + chat Provider 目录（不含密钥）。 */
  async options(user: AuthUser) {
    if (!user.isSystemAdmin && (await this.administeredSpaceIds(user.id)).length === 0) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "只有管理员可以发起云端模型申请" });
    }
    const spaces = user.isSystemAdmin
      ? await this.prisma.space.findMany({
          where: { archivedAt: null },
          select: { id: true, name: true },
          orderBy: { createdAt: "asc" },
        })
      : await this.prisma.space.findMany({
          where: { archivedAt: null, members: { some: { userId: user.id, role: "admin" } } },
          select: { id: true, name: true },
          orderBy: { createdAt: "asc" },
        });
    const providers = await this.prisma.modelProvider.findMany({
      where: { kind: "chat", enabled: true },
      select: { id: true, name: true, baseUrl: true, models: true, discovered: true },
      orderBy: { createdAt: "asc" },
    });
    return {
      spaces,
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        models: Array.isArray(p.models) ? p.models.filter((x): x is string => typeof x === "string") : [],
        cloud: providerIsCloud({ baseUrl: p.baseUrl, discovered: p.discovered }),
      })),
      purposes: CLOUD_PURPOSES,
    };
  }

  private summaryText(
    row: { id: string; targetId: string | null },
    payload: StoredPayload,
    verb: string,
  ): string {
    const model = payload.model ?? "云端模型";
    return `云端模型申请 ${model} ${verb}（space=${row.targetId ?? "-"}）`;
  }

  private view(
    row: {
      id: string;
      type: string;
      targetType: string;
      targetId: string | null;
      requestedBy: string;
      status: string;
      payload: Prisma.JsonValue;
      comment: string | null;
      decidedBy: string | null;
      decidedAt: Date | null;
      expiresAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    },
    extra: { spaceName?: string; providerName?: string; requesterName?: string; requesterEmail?: string; deciderName?: string },
  ) {
    const payload = payloadOf(row.payload);
    return {
      id: row.id,
      type: row.type,
      targetType: row.targetType,
      targetId: row.targetId,
      targetName: extra.spaceName ?? null,
      requestedBy: row.requestedBy,
      requesterName: extra.requesterName ?? null,
      requesterEmail: extra.requesterEmail ?? null,
      status: row.status,
      payload,
      providerName: extra.providerName ?? null,
      comment: row.comment,
      decidedBy: row.decidedBy,
      deciderName: extra.deciderName ?? null,
      decidedAt: row.decidedAt,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}