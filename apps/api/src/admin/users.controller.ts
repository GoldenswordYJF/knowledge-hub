import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import argon2 from "argon2";
import { uuidv7 } from "@kh/shared";
import {
  IsEmail,
  IsIn,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from "class-validator";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { PrismaService } from "../prisma/prisma.service";

const USER_SELECT = {
  id: true,
  email: true,
  name: true,
  kind: true,
  status: true,
  isSystemAdmin: true,
  createdAt: true,
  lastLoginAt: true,
} satisfies Prisma.UserSelect;

const PASSWORD_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

class CreateUserDto {
  @IsString()
  @MinLength(1, { message: "姓名不能为空" })
  @MaxLength(120, { message: "姓名最多 120 个字符" })
  @Matches(/\S/, { message: "姓名不能为空" })
  name!: string;

  @IsEmail({}, { message: "邮箱格式不正确" })
  @MaxLength(320, { message: "邮箱最多 320 个字符" })
  email!: string;

  @IsString()
  @MinLength(10, { message: "密码至少 10 位" })
  @MaxLength(200, { message: "密码最多 200 个字符" })
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, { message: "密码必须同时包含字母和数字" })
  password!: string;
}

class UpdateUserDto {
  @ValidateIf((_value, value) => value !== undefined)
  @IsString()
  @MinLength(1, { message: "姓名不能为空" })
  @MaxLength(120, { message: "姓名最多 120 个字符" })
  @Matches(/\S/, { message: "姓名不能为空" })
  name?: string;

  @ValidateIf((_value, value) => value !== undefined)
  @IsEmail({}, { message: "邮箱格式不正确" })
  @MaxLength(320, { message: "邮箱最多 320 个字符" })
  email?: string;

  @ValidateIf((_value, value) => value !== undefined)
  @IsIn(["active", "disabled"], { message: "状态只能是 active 或 disabled" })
  status?: "active" | "disabled";

  @ValidateIf((_value, value) => value !== undefined)
  @IsString()
  @MinLength(10, { message: "密码至少 10 位" })
  @MaxLength(200, { message: "密码最多 200 个字符" })
  @Matches(/^(?=.*[A-Za-z])(?=.*\d).+$/, { message: "密码必须同时包含字母和数字" })
  password?: string;
}

type UserProfile = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;
type UserUsage = {
  sessions: number;
  deviceSessions: number;
  memberships: number;
  blockers: Array<{ key: string; label: string; count: number }>;
  canDelete: boolean;
};

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  list(): Promise<UserProfile[]> {
    return this.prisma.user.findMany({ select: USER_SELECT, orderBy: { createdAt: "asc" } });
  }

  async detail(id: string): Promise<UserProfile & { usage: UserUsage }> {
    const user = await this.prisma.user.findUnique({ where: { id }, select: USER_SELECT });
    if (!user) throw new NotFoundException("用户不存在");
    return { ...user, usage: await this.usage(this.prisma, id) };
  }

  async create(dto: CreateUserDto): Promise<UserProfile> {
    const email = dto.email.trim().toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email }, select: { id: true } })) {
      throw new ConflictException({ code: "EMAIL_IN_USE", message: "邮箱已被使用" });
    }
    const passwordHash = await argon2.hash(dto.password, PASSWORD_OPTIONS);
    try {
      return await this.prisma.user.create({
        data: { id: uuidv7(), email, name: dto.name.trim(), passwordHash, kind: "member", status: "active" },
        select: USER_SELECT,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException({ code: "EMAIL_IN_USE", message: "邮箱已被使用" });
      }
      throw error;
    }
  }

  async update(actorId: string, id: string, dto: UpdateUserDto): Promise<{ id: string; status: string }> {
    if ([dto.name, dto.email, dto.status, dto.password].every((value) => value === undefined)) {
      throw new BadRequestException("没有可更新的字段");
    }
    const email = dto.email?.trim().toLowerCase();
    const passwordHash = dto.password ? await argon2.hash(dto.password, PASSWORD_OPTIONS) : undefined;
    const updated = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; email: string; is_system_admin: boolean }[]>`
        SELECT id, email, is_system_admin FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      const user = rows[0];
      if (!user) throw new NotFoundException("用户不存在");
      if (dto.status === "disabled" && (id === actorId || user.is_system_admin)) {
        throw new ForbiddenException("不能停用当前账号或系统管理员");
      }
      if (email && email !== user.email.toLowerCase()) {
        const duplicate = await tx.user.findUnique({ where: { email }, select: { id: true } });
        if (duplicate) throw new ConflictException({ code: "EMAIL_IN_USE", message: "邮箱已被使用" });
      }
      const next = await tx.user.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(passwordHash !== undefined ? { passwordHash } : {}),
        },
        select: USER_SELECT,
      });
      const emailChanged = email !== undefined && email !== user.email.toLowerCase();
      const revoke = dto.status === "disabled" || passwordHash !== undefined || emailChanged;
      if (revoke) await this.revokeSessions(tx, id);
      return next;
    });
    return { id: updated.id, status: updated.status };
  }

  async delete(actorId: string, id: string): Promise<{ id: string; deleted: true }> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ is_system_admin: boolean }[]>`
        SELECT is_system_admin FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      const user = rows[0];
      if (!user) throw new NotFoundException("用户不存在");
      if (id === actorId || user.is_system_admin) {
        throw new ForbiddenException("不能删除当前账号或系统管理员");
      }
      const usage = await this.usage(tx, id);
      if (!usage.canDelete) {
        throw new ConflictException({
          code: "USER_HAS_REFERENCES",
          message: "用户仍被业务或审计数据引用，不能删除",
          details: { blockers: usage.blockers },
        });
      }
      await tx.user.delete({ where: { id } });
    });
    return { id, deleted: true };
  }

  private async revokeSessions(tx: Prisma.TransactionClient, id: string): Promise<void> {
    await tx.session.deleteMany({ where: { userId: id } });
    await tx.deviceSession.updateMany({ where: { userId: id }, data: { revokedAt: new Date() } });
    await tx.pushDevice.deleteMany({ where: { userId: id } });
  }

  private async usage(tx: Prisma.TransactionClient, id: string): Promise<UserUsage> {
    const [sessions, deviceSessions, memberships, ...counts] = await Promise.all([
      tx.session.count({ where: { userId: id } }),
      tx.deviceSession.count({ where: { userId: id } }),
      tx.spaceMember.count({ where: { userId: id } }),
      tx.space.count({ where: { ownerId: id } }),
      tx.page.count({ where: { createdBy: id } }),
      tx.page.count({ where: { updatedBy: id } }),
      tx.page.count({ where: { publicApprovedBy: id } }),
      tx.invite.count({ where: { createdBy: id } }),
      tx.invite.count({ where: { acceptedBy: id } }),
      tx.pageAcl.count({ where: { grantedBy: id } }),
      tx.object.count({ where: { createdBy: id } }),
      tx.approval.count({ where: { requestedBy: id } }),
      tx.approval.count({ where: { decidedBy: id } }),
      tx.systemSetting.count({ where: { updatedBy: id } }),
      tx.backup.count({ where: { createdBy: id } }),
      tx.passwordReset.count({ where: { createdBy: id } }),
    ]);
    const labels = [
      ["ownedSpaces", "拥有的空间"],
      ["pagesCreated", "创建的页面"],
      ["pagesUpdated", "更新的页面"],
      ["pagesPublicApproved", "公开审批的页面"],
      ["invitesCreated", "创建的邀请"],
      ["invitesAccepted", "接受的邀请"],
      ["aclGrantedBy", "授权的页面 ACL"],
      ["objects", "上传的对象"],
      ["pageApprovals", "发起的审批"],
      ["decidedApprovals", "处理的审批"],
      ["systemSettings", "修改的系统设置"],
      ["backups", "创建的备份"],
      ["passwordResetsBy", "创建的重置记录"],
    ] as const;
    const blockers = labels
      .map(([key, label], index) => ({ key, label, count: counts[index]! }))
      .filter((item) => item.count > 0);
    return { sessions, deviceSessions, memberships, blockers, canDelete: blockers.length === 0 };
  }
}

@Controller("admin/users")
@RequireSysadmin()
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Post()
  create(@Body() dto: CreateUserDto) {
    return this.users.create(dto);
  }

  @Get(":id")
  detail(@Param("id", ParseUUIDPipe) id: string) {
    return this.users.detail(id);
  }

  @Patch(":id")
  update(@CurrentUser() actor: AuthUser, @Param("id", ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto) {
    return this.users.update(actor.id, id, dto);
  }

  @Delete(":id")
  remove(@CurrentUser() actor: AuthUser, @Param("id", ParseUUIDPipe) id: string) {
    return this.users.delete(actor.id, id);
  }
}
