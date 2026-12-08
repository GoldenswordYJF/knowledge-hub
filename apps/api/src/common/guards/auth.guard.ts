import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PrismaService } from "../../prisma/prisma.service";
import { IS_PUBLIC_KEY, type AuthUser } from "../auth-context";
import { SESSION_COOKIE, hashToken } from "../session";
import type { KhRequest } from "../request-context";

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    const req = ctx.switchToHttp().getRequest<KhRequest>();
    const authorization = req.header("authorization");

    if (authorization !== undefined) {
      const match = /^Bearer ([0-9a-f]{64})$/i.exec(authorization);
      if (!match) throw new UnauthorizedException("访问令牌无效");
      const device = await this.prisma.deviceSession.findUnique({
        where: { accessTokenHash: hashToken(match[1]!.toLowerCase()) },
        include: { user: true },
      });
      if (
        !device ||
        device.revokedAt ||
        device.accessExpiresAt.getTime() <= Date.now() ||
        device.user.status !== "active"
      ) {
        throw new UnauthorizedException("访问令牌无效或已过期");
      }
      req.authKind = "bearer";
      req.user = { ...toAuthUser(device.user), deviceId: device.id };
      if (device.lastSeenAt.getTime() <= Date.now() - 60_000) {
        await this.prisma.deviceSession.updateMany({
          where: { id: device.id },
          data: { lastSeenAt: new Date() },
        });
      }
      return true;
    }

    const token = req.cookies?.[SESSION_COOKIE];
    if (token) {
      const session = await this.prisma.session.findUnique({
        where: { tokenHash: hashToken(token) },
        include: { user: true },
      });
      if (session && session.expiresAt.getTime() > Date.now() && session.user.status === "active") {
        req.authKind = "cookie";
        req.user = toAuthUser(session.user);
        return true;
      }
    }
    if (isPublic) {
      req.user = null;
      return true;
    }
    throw new UnauthorizedException("未认证或会话已过期");
  }
}

function toAuthUser(user: {
  id: string;
  email: string;
  name: string;
  isSystemAdmin: boolean;
  kind: string;
}): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isSystemAdmin: user.isSystemAdmin,
    kind: user.kind,
  };
}
