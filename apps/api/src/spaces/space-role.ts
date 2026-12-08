import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-context";

export const SPACE_ROLE_RANK = { viewer: 1, editor: 2, admin: 3 } as const;
export type SpaceRole = keyof typeof SPACE_ROLE_RANK;

export const REQUIRED_SPACE_ROLE_KEY = "kh:reqSpaceRole";
/** 要求当前用户在本空间（路由 :id 或 :spaceId）至少具备某角色。 */
export const RequireSpaceRole = (role: SpaceRole) =>
  SetMetadata(REQUIRED_SPACE_ROLE_KEY, role);

/** 解析用户在某空间的有效角色；系统管理员视为 admin；无权返回 null。 */
export async function resolveSpaceRole(
  prisma: PrismaService,
  user: AuthUser,
  spaceId: string,
): Promise<SpaceRole | null> {
  if (user.isSystemAdmin) return "admin";
  const m = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId, userId: user.id } },
  });
  return m ? (m.role as SpaceRole) : null;
}

@Injectable()
export class SpaceRoleGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const min = this.reflector.getAllAndOverride<SpaceRole | undefined>(
      REQUIRED_SPACE_ROLE_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!min) return true;

    const req = ctx
      .switchToHttp()
      .getRequest<Request & { user?: AuthUser | null; params?: Record<string, string> }>();
    if (!req.user) throw new UnauthorizedException();

    const spaceId = req.params?.spaceId ?? req.params?.id;
    if (!spaceId) throw new ForbiddenException("缺少空间标识");

    const role = await resolveSpaceRole(this.prisma, req.user, spaceId);
    if (!role || SPACE_ROLE_RANK[role] < SPACE_ROLE_RANK[min]) {
      throw new ForbiddenException("空间权限不足");
    }
    return true;
  }
}
