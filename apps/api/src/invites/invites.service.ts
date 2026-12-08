import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import * as argon2 from "argon2";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuthService } from "../auth/auth.service";
import { hashToken, newToken } from "../common/session";
import type { AuthUser } from "../common/auth-context";
import { resolveSpaceRole } from "../spaces/space-role";
import type { AcceptInviteDto, CreateInviteDto } from "./dto";

const DEFAULT_TTL_DAYS = 7;

@Injectable()
export class InvitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async list(user: AuthUser) {
    const where = user.isSystemAdmin
      ? {}
      : await this.adminSpaceFilter(user);
    const rows = await this.prisma.invite.findMany({
      where,
      include: { space: { select: { id: true, name: true, slug: true } } },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: r.role,
      spaceId: r.spaceId,
      space: r.space,
      expiresAt: r.expiresAt,
      acceptedAt: r.acceptedAt,
      createdAt: r.createdAt,
    }));
  }

  private async adminSpaceFilter(user: AuthUser) {
    const admined = await this.prisma.spaceMember.findMany({
      where: { userId: user.id, role: "admin" },
      select: { spaceId: true },
    });
    return { spaceId: { in: admined.map((a) => a.spaceId) } };
  }

  async create(user: AuthUser, dto: CreateInviteDto) {
    let spaceId = dto.spaceId ?? null;
    if (!user.isSystemAdmin) {
      if (!spaceId) throw new BadRequestException("空间管理员必须指定空间");
      const role = await resolveSpaceRole(this.prisma, user, spaceId);
      if (role !== "admin") throw new BadRequestException("只能在本空间创建邀请");
    }
    if (spaceId) {
      const space = await this.prisma.space.findUnique({ where: { id: spaceId } });
      if (!space) throw new NotFoundException("空间不存在");
    }
    const token = newToken();
    const invite = await this.prisma.invite.create({
      data: {
        id: uuidv7(),
        tokenHash: hashToken(token),
        email: dto.email ?? null,
        role: dto.role,
        spaceId,
        createdBy: user.id,
        expiresAt: new Date(Date.now() + DEFAULT_TTL_DAYS * 86400_000),
      },
    });
    // 明文 token 仅此一次返回，库中只存哈希。
    return { id: invite.id, token, expiresAt: invite.expiresAt, role: invite.role };
  }

  async revoke(user: AuthUser, id: string) {
    const invite = await this.prisma.invite.findUnique({ where: { id } });
    if (!invite) throw new NotFoundException("邀请不存在");
    if (!user.isSystemAdmin) {
      if (!invite.spaceId) throw new BadRequestException("无权撤销该邀请");
      const role = await resolveSpaceRole(this.prisma, user, invite.spaceId);
      if (role !== "admin") throw new BadRequestException("只能撤销本空间邀请");
    }
    await this.prisma.invite.delete({ where: { id } });
    return { ok: true };
  }

  async accept(
    token: string,
    dto: AcceptInviteDto,
    meta: { ip?: string; userAgent?: string },
  ): Promise<{ user: AuthUser; sessionToken: string; csrf: string }> {
    const invite = await this.prisma.invite.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (!invite) throw new BadRequestException("邀请无效");
    if (invite.acceptedBy) throw new BadRequestException("邀请已被使用");
    if (invite.expiresAt.getTime() < Date.now()) throw new BadRequestException("邀请已过期");
    if (invite.email && invite.email.toLowerCase() !== dto.email.toLowerCase()) {
      throw new BadRequestException("邮箱与邀请不符");
    }

    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });
    if (existing) throw new ConflictException("该邮箱已注册，请直接登录");

    const hash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
    const user = await this.prisma.user.create({
      data: {
        id: uuidv7(),
        email: dto.email.toLowerCase(),
        name: dto.email.split("@")[0] ?? "member",
        passwordHash: hash,
        kind: "member",
        status: "active",
      },
    });

    await this.prisma.invite.update({
      where: { id: invite.id },
      data: { acceptedBy: user.id, acceptedAt: new Date() },
    });
    if (invite.spaceId) {
      const memberRole = invite.role === "space_admin" ? "admin" : invite.role;
      await this.prisma.spaceMember.create({
        data: { spaceId: invite.spaceId, userId: user.id, role: memberRole },
      });
    }

    const login = await this.auth.login(user.email, dto.password, meta);
    return { user: login.user, sessionToken: login.token, csrf: login.csrf };
  }
}
