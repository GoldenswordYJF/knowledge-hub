import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { CurrentUser, Public, type AuthUser } from "../common/auth-context";
import { CSRF_COOKIE, SESSION_COOKIE } from "../common/session";
import { env } from "../config/env";
import { InvitesService } from "./invites.service";
import { AcceptInviteDto, CreateInviteDto } from "./dto";

const TTL_MS = env.session.ttlDays * 24 * 60 * 60 * 1000;

@Controller("invites")
export class InvitesController {
  constructor(private readonly invites: InvitesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.invites.list(user);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateInviteDto) {
    return this.invites.create(user, dto);
  }

  @Delete(":id")
  revoke(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.invites.revoke(user, id);
  }

  @Public()
  @Post(":token/accept")
  @HttpCode(200)
  async accept(
    @Param("token") token: string,
    @Body() dto: AcceptInviteDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { user, sessionToken, csrf } = await this.invites.accept(token, dto, {
      ip: req.ip,
      userAgent: req.header("user-agent"),
    });
    res.cookie(SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: TTL_MS,
      secure: env.nodeEnv === "production",
    });
    res.cookie(CSRF_COOKIE, csrf, {
      sameSite: "lax",
      path: "/",
      maxAge: TTL_MS,
      secure: env.nodeEnv === "production",
    });
    return { user };
  }
}
