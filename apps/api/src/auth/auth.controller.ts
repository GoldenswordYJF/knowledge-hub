import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { Public, CurrentUser } from "../common/auth-context";
import type { AuthUser } from "../common/auth-context";
import { CSRF_COOKIE, SESSION_COOKIE } from "../common/session";
import { env } from "../config/env";
import { SpacesService } from "../spaces/spaces.service";
import { AuthService } from "./auth.service";
import { ChangePasswordDto, LoginDto } from "./dto";
import { LoginRateLimitGuard } from "../common/guards/login-rate-limit.guard";

const TTL_MS = env.session.ttlDays * 24 * 60 * 60 * 1000;

@Controller("auth")
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly spaces: SpacesService,
  ) {}

  @Public()
  @UseGuards(LoginRateLimitGuard)
  @Post("login")
  @HttpCode(200)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { user, token, csrf } = await this.auth.login(dto.email, dto.password, {
      ip: req.ip,
      userAgent: req.header("user-agent"),
    });
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: TTL_MS,
      secure: env.nodeEnv === "production",
    });
    // 供前端读取并回显到 x-csrf-token，故不设 httpOnly。
    res.cookie(CSRF_COOKIE, csrf, {
      sameSite: "lax",
      path: "/",
      maxAge: TTL_MS,
      secure: env.nodeEnv === "production",
    });
    return { user };
  }

  @Post("logout")
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.clearCookie(CSRF_COOKIE, { path: "/" });
  }

  @Get("me")
  async me(@CurrentUser() user: AuthUser) {
    const spaces = await this.spaces.listVisibleMine(user);
    const canMaintain =
      user.isSystemAdmin ||
      spaces.some((s) => s.myRole === "admin" || s.myRole === "editor");
    return { user, spaces, canMaintain };
  }

  @Post("password")
  @HttpCode(204)
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.changePassword(user.id, dto.currentPassword, dto.newPassword);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.clearCookie(CSRF_COOKIE, { path: "/" });
  }
}
