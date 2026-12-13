import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-context";
import { clampLimit, decodeCursor, encodeCursor, envelope, filtersHash } from "../common/cursor";
import { DEFAULT_TZ, dueRange, isValidTimeZone, parseDueAt } from "./secretary-time";
import { isDescendant } from "./secretary-validate";
import { SecretaryDependenciesService } from "./secretary-dependencies.service";
import { PRIORITIES, STATUSES } from "./secretary.dto";
import type { CreateSecretaryTaskDto, PatchSecretaryTaskDto } from "./secretary.dto";

const STATUS_SET = new Set(["inbox", "planned", "doing", "done", "cancelled"]);

/**
 * @IsOptional() 会同时放过 undefined 与 null，且 class-validator 对 null 不做类型校验；
 * 因此服务层必须自行把"已显式传入但类型/枚举不合法"的值转成 400，而不是让它落到 Prisma 变成 500。
 */
function validationError(message: string): BadRequestException {
  return new BadRequestException({ code: "VALIDATION_ERROR", message });
}

function asString(value: unknown, message: string): string {
  if (typeof value !== "string") throw validationError(message);
  return value;
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], message: string): T {
  const list: readonly string[] = allowed;
  if (typeof value !== "string" || !list.includes(value)) throw validationError(message);
  return value as T;
}
const VIEW = { id: true, title: true, detail: true, status: true, priority: true, dueAt: true, parentTaskId: true, source: true, createdAt: true, updatedAt: true } as const;

@Injectable()
export class SecretaryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly deps: SecretaryDependenciesService,
  ) {}

  async list(user: AuthUser, q: { status?: string; due?: string; limit?: string; cursor?: string; tz?: string }) {
    const tz = q.tz ?? DEFAULT_TZ;
    if (!isValidTimeZone(tz)) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "tz 无效" });
    const statuses = (q.status ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (statuses.some((s) => !STATUS_SET.has(s))) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "status 仅支持 inbox/planned/doing/done/cancelled" });
    }
    if (q.due && !["overdue", "today", "week"].includes(q.due)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "due 仅支持 overdue/today/week" });
    }
    const limit = clampLimit(q.limit, 20, 100);
    const f = filtersHash({ status: statuses.join(","), due: q.due ?? null, tz });
    const expect = { u: user.id, f, s: "secretary_tasks", d: "desc" } as const;
    const k = q.cursor ? decodeCursor(q.cursor, expect, ["createdAt", "id"]) : null;
    const where: Prisma.SecretaryTaskWhereInput = {
      userId: user.id,
      deletedAt: null,
      ...(statuses.length ? { status: { in: statuses } } : {}),
    };
    if (q.due) {
      const range = dueRange(q.due as "overdue" | "today" | "week", new Date(), tz);
      if (range.gte || range.lt) {
        where.dueAt = { ...(range.gte ? { gte: range.gte } : {}), ...(range.lt ? { lt: range.lt } : {}) };
      }
    }
    if (k) {
      const at = new Date(String(k.createdAt));
      if (Number.isNaN(at.getTime())) {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "游标无效或已失效" });
      }
      where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: String(k.id) } }];
    }
    const rows = await this.prisma.secretaryTask.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        ...VIEW,
        children: { where: { deletedAt: null }, select: { status: true } },
        _count: {
          select: {
            dependsOn: {
              where: { dependsOn: { userId: user.id, status: { notIn: ["done", "cancelled"] }, deletedAt: null } },
            },
            children: { where: { deletedAt: null } },
          },
        },
      },
    });
    const items = rows.map(({ children, _count, ...task }) => ({
      ...task,
      openDeps: _count.dependsOn,
      childTotal: _count.children,
      childDone: children.filter((c) => c.status === "done").length,
    }));
    return envelope(items, limit, (last) =>
      encodeCursor({ ...expect, k: { createdAt: last.createdAt.toISOString(), id: last.id } }),
    );
  }

  async detail(user: AuthUser, id: string) {
    const row = await this.prisma.secretaryTask.findFirst({
      where: { id, userId: user.id, deletedAt: null },
      select: {
        ...VIEW,
        parent: { select: { id: true, title: true, status: true, dueAt: true } },
        children: {
          where: { deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { id: true, title: true, status: true, dueAt: true },
        },
      },
    });
    if (!row) throw new NotFoundException({ code: "NOT_FOUND", message: "任务不存在" });
    const { parent, children, ...task } = row;
    const relations = await this.deps.summary(user.id, id);
    return { task, parent, children, ...relations };
  }

  async create(user: AuthUser, dto: CreateSecretaryTaskDto) {
    const due = parseDueAt(dto.dueAt ?? null, new Date(), DEFAULT_TZ);
    if (!due.ok) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "dueAt 无效" });
    const title = dto.title.trim();
    if (!title) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "标题不能为空" });
    if (dto.parentTaskId) await this.assertOwned(user.id, dto.parentTaskId);
    const row = await this.prisma.secretaryTask.create({
      data: {
        id: uuidv7(),
        userId: user.id,
        parentTaskId: dto.parentTaskId ?? null,
        title,
        detail: dto.detail?.trim() ?? "",
        status: due.value ? "planned" : "inbox",
        priority: dto.priority ?? "normal",
        dueAt: due.value,
        source: "manual",
        sourceText: dto.sourceText ?? null,
      },
      select: VIEW,
    });
    return row;
  }

  async patch(user: AuthUser, id: string, dto: PatchSecretaryTaskDto) {
    await this.assertOwned(user.id, id);
    if (dto.status === "done" && dto.force !== true) {
      const open = await this.deps.openPredecessors(user.id, id);
      if (open.length) {
        throw new ConflictException({
          code: "SECRETARY_DEPENDENCY_OPEN",
          message: "存在未完成的前置任务",
          details: { openDependencies: open },
        });
      }
    }
    const data: Prisma.SecretaryTaskUpdateInput = { updatedAt: new Date() };
    if (dto.title !== undefined) {
      const title = typeof dto.title === "string" ? dto.title.trim() : "";
      if (!title) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "标题不能为空" });
      data.title = title;
    }
    if (dto.detail !== undefined) data.detail = asString(dto.detail, "detail 必须是字符串").trim();
    if (dto.priority !== undefined) {
      data.priority = asEnum(dto.priority, PRIORITIES, "priority 仅支持 low/normal/high");
    }
    if (dto.status !== undefined) {
      data.status = asEnum(dto.status, STATUSES, "status 仅支持 inbox/planned/doing/done/cancelled");
    }
    if (dto.dueAt !== undefined) {
      if (dto.dueAt !== null && typeof dto.dueAt !== "string") {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "dueAt 无效" });
      }
      const due = parseDueAt(dto.dueAt, new Date(), DEFAULT_TZ);
      if (!due.ok) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "dueAt 无效" });
      data.dueAt = due.value;
    }
    if (dto.parentTaskId !== undefined) {
      if (dto.parentTaskId !== null && typeof dto.parentTaskId !== "string") {
        throw new BadRequestException({ code: "VALIDATION_ERROR", message: "parentTaskId 无效" });
      }
      if (dto.parentTaskId === null) {
        data.parent = { disconnect: true };
      } else {
        await this.assertOwned(user.id, dto.parentTaskId);
        const rows = await this.prisma.secretaryTask.findMany({
          where: { userId: user.id, deletedAt: null },
          select: { id: true, parentTaskId: true },
        });
        const parentOf = new Map(rows.map((r) => [r.id, r.parentTaskId]));
        if (isDescendant(parentOf, dto.parentTaskId, id)) {
          throw new BadRequestException({ code: "SECRETARY_CYCLE", message: "目标不能是自己或自己的后代" });
        }
        data.parent = { connect: { id: dto.parentTaskId } };
      }
    }
    const row = await this.prisma.secretaryTask.update({ where: { id }, data, select: VIEW });
    return row;
  }

  async remove(user: AuthUser, id: string) {
    await this.assertOwned(user.id, id);
    await this.prisma.$transaction([
      this.prisma.secretaryTask.update({ where: { id }, data: { deletedAt: new Date() } }),
      this.prisma.secretaryTask.updateMany({
        where: { parentTaskId: id, userId: user.id, deletedAt: null },
        data: { parentTaskId: null },
      }),
    ]);
    return { ok: true };
  }

  async assertOwned(userId: string, id: string) {
    const row = await this.prisma.secretaryTask.findFirst({
      where: { id, userId, deletedAt: null },
      select: { id: true },
    });
    if (!row) throw new NotFoundException({ code: "NOT_FOUND", message: "任务不存在" });
    return row;
  }
}
