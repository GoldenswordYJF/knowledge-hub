import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import type { AuthUser } from "../auth-context";

export const REQUIRE_SYSADMIN_KEY = "kh:reqSysadmin";
/** 标记端点仅系统管理员可访问。 */
export const RequireSysadmin = () => SetMetadata(REQUIRE_SYSADMIN_KEY, true);

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const needSysadmin = this.reflector.getAllAndOverride<boolean>(
      REQUIRE_SYSADMIN_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!needSysadmin) return true;

    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser | null }>();
    if (!req.user?.isSystemAdmin) {
      throw new ForbiddenException("需要系统管理员权限");
    }
    return true;
  }
}
