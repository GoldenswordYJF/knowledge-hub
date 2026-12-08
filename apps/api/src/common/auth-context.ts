import { SetMetadata, createParamDecorator, ExecutionContext } from "@nestjs/common";

export const IS_PUBLIC_KEY = "kh:isPublic";
/** 标记无需鉴权的端点（登录 / 接受邀请等）。 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/** 认证上下文中的用户（守卫注入）。 */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isSystemAdmin: boolean;
  kind: string;
  deviceId?: string;
}

/** 把请求上的 user 作为控制器参数注入。 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser | null => {
    const req = ctx.switchToHttp().getRequest<{ user?: AuthUser | null }>();
    return req.user ?? null;
  },
);
