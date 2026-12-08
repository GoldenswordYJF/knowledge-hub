import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-context";
import { resolveSpaceRole } from "./space-role";
import { AclService } from "../pages/acl.service";
import type { AddMemberDto, CreateSpaceDto, UpdateMemberDto, UpdateSpaceDto } from "./dto";

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base.length >= 3 ? base : `space-${uuidv7().slice(0, 8)}`;
}

@Injectable()
export class SpacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
  ) {}

  async listVisibleMine(user: AuthUser) {
    if (user.isSystemAdmin) return this.listMine(user);
    const ids = await this.acl.visibleSpaceIds(user);
    if (!ids.length) return [];
    const rows = await this.prisma.space.findMany({
      where: { id: { in: ids }, archivedAt: null },
      include: { members: { where: { userId: user.id }, select: { role: true } } },
      orderBy: { createdAt: "asc" },
    });
    return rows.map(({ members, ...space }) => ({ ...space, myRole: members[0]?.role ?? "viewer" }));
  }

  /** 我的空间列表；`archived: true` 只列已归档项（默认口径不变，供管理页做"恢复"）。 */
  async listMine(user: AuthUser, opts?: { archived?: boolean }) {
    const spaceWhere = opts?.archived ? { archivedAt: { not: null } } : { archivedAt: null };
    if (user.isSystemAdmin) {
      const rows = await this.prisma.space.findMany({
        where: spaceWhere,
        orderBy: { createdAt: "asc" },
      });
      return rows.map((s) => ({ ...s, myRole: "admin" }));
    }
    const ms = await this.prisma.spaceMember.findMany({
      where: { userId: user.id, space: spaceWhere },
      include: { space: true },
      orderBy: { createdAt: "asc" },
    });
    return ms.map((m) => ({ ...m.space, myRole: m.role as string }));
  }

  async create(user: AuthUser, dto: CreateSpaceDto) {
    const slug = dto.slug ?? (await this.uniqueSlug(dto.name));
    try {
      return await this.prisma.space.create({
        data: {
          id: uuidv7(),
          name: dto.name,
          slug,
          description: dto.description ?? null,
          kind: dto.kind ?? "internal",
          ownerId: user.id,
          members: { create: { userId: user.id, role: "admin" } },
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") {
        throw new ConflictException("空间标识（slug）已存在");
      }
      throw e;
    }
  }

  /**
   * 「随手贴」收件箱：每个用户一个私有空间，slug 固定为 inbox-<userId>，幂等创建。
   * 用 slug 而非新列做标记，避免为一次性功能改空间表；归属校验防止同名 slug 被他人占用。
   */
  async ensureInbox(user: AuthUser) {
    const slug = `inbox-${user.id}`;
    const existing = await this.prisma.space.findUnique({ where: { slug } });
    if (existing) {
      if (existing.ownerId !== user.id) throw new ConflictException("随手贴空间标识冲突");
      if (existing.archivedAt) {
        const restored = await this.update(existing.id, { status: "active" });
        return { ...restored, myRole: "admin" as const };
      }
      return { ...existing, myRole: "admin" as const };
    }
    try {
      const created = await this.prisma.space.create({
        data: {
          id: uuidv7(),
          name: "随手贴",
          slug,
          kind: "internal",
          ownerId: user.id,
          members: { create: { userId: user.id, role: "admin" } },
        },
      });
      return { ...created, myRole: "admin" as const };
    } catch (e) {
      if ((e as { code?: string }).code !== "P2002") throw e;
      const again = await this.prisma.space.findUnique({ where: { slug } });
      if (!again || again.ownerId !== user.id) throw new ConflictException("随手贴空间标识冲突");
      return { ...again, myRole: "admin" as const };
    }
  }

  private async uniqueSlug(name: string): Promise<string> {
    for (let i = 0; i < 5; i++) {
      const candidate = i === 0 ? slugify(name) : `${slugify(name)}-${i}`;
      const hit = await this.prisma.space.findUnique({ where: { slug: candidate } });
      if (!hit) return candidate;
    }
    return `space-${uuidv7().slice(0, 12)}`;
  }

  async get(user: AuthUser, spaceId: string) {
    const role = await resolveSpaceRole(this.prisma, user, spaceId);
    if (!role) throw new NotFoundException("空间不存在或无访问权限");
    const space = await this.prisma.space.findUnique({ where: { id: spaceId } });
    if (!space) throw new NotFoundException();
    return { ...space, myRole: role };
  }

  async update(spaceId: string, dto: UpdateSpaceDto) {
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.kind !== undefined) data.kind = dto.kind;
    if (dto.status === "archived") data.archivedAt = new Date();
    if (dto.status === "active") data.archivedAt = null;
    if (dto.status === undefined) return this.prisma.space.update({ where: { id: spaceId }, data });
    // 归档/恢复联动 aclVersion：否则 APP 离线缓存不经 409 清除（评审#19）。
    return this.prisma.$transaction(async (tx) => {
      const space = await tx.space.update({ where: { id: spaceId }, data });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = ${spaceId}::uuid`;
      return space;
    });
  }

  async members(spaceId: string) {
    return this.prisma.spaceMember.findMany({
      where: { spaceId },
      include: { user: { select: { id: true, email: true, name: true, kind: true } } },
      orderBy: { createdAt: "asc" },
    });
  }

  async addMember(spaceId: string, dto: AddMemberDto) {
    const target = await this.prisma.user.findUnique({ where: { id: dto.userId } });
    if (!target) throw new NotFoundException("用户不存在");
    const existing = await this.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId: dto.userId } },
    });
    if (existing) throw new ConflictException("该用户已是空间成员");
    return this.prisma.$transaction(async (tx) => {
      const member = await tx.spaceMember.create({
        data: { spaceId, userId: dto.userId, role: dto.role },
      });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = ${spaceId}::uuid`;
      return member;
    });
  }

  async updateMember(spaceId: string, memberId: string, dto: UpdateMemberDto) {
    const space = await this.prisma.space.findUnique({ where: { id: spaceId } });
    if (space && space.ownerId === memberId && dto.role !== "admin") {
      throw new BadRequestException("不能下调空间所有者角色");
    }
    return this.prisma.$transaction(async (tx) => {
      const member = await tx.spaceMember.update({
        where: { spaceId_userId: { spaceId, userId: memberId } },
        data: { role: dto.role },
      });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = ${spaceId}::uuid`;
      return member;
    });
  }

  async removeMember(spaceId: string, memberId: string) {
    const space = await this.prisma.space.findUnique({ where: { id: spaceId } });
    if (space?.ownerId === memberId) throw new BadRequestException("不能移除空间所有者");
    return this.prisma.$transaction(async (tx) => {
      await tx.spaceMember.delete({
        where: { spaceId_userId: { spaceId, userId: memberId } },
      });
      await tx.$executeRaw`UPDATE spaces SET acl_version = acl_version + 1 WHERE id = ${spaceId}::uuid`;
      return { ok: true };
    });
  }
}
