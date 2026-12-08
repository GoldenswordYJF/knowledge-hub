import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { IS_PUBLIC_KEY } from "../auth-context";
import { CSRF_COOKIE, CSRF_HEADER } from "../session";
import type { KhRequest } from "../request-context";

const SAFE = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

/** 双重提交 Cookie CSRF：登录后的非安全方法需回显 x-csrf-token，且与会话 Cookie 绑定。 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx
      .switchToHttp()
      .getRequest<KhRequest>();

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    // 未认证或公开端点（登录/接受邀请）无需 CSRF；安全方法无需 CSRF。
    if (isPublic || !req.user || req.authKind === "bearer" || SAFE.has(req.method.toUpperCase())) return true;

    const cookie = req.cookies?.[CSRF_COOKIE];
    const header = req.header(CSRF_HEADER);
    if (!cookie || !header || cookie !== header) {
      throw new ForbiddenException("CSRF 校验失败");
    }
    return true;
  }
}
