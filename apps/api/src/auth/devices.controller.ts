import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { CurrentUser, Public, type AuthUser } from "../common/auth-context";
import { DeviceRequestGuard } from "../common/guards/device-request.guard";
import { LoginRateLimitGuard } from "../common/guards/login-rate-limit.guard";
import { DeviceAuthService } from "./devices.service";
import { DeviceLoginDto, DeviceRefreshDto } from "./devices.dto";

@Controller("auth")
export class DevicesController {
  constructor(private readonly devices: DeviceAuthService) {}

  @Public()
  @UseGuards(LoginRateLimitGuard, DeviceRequestGuard)
  @Post("device/login")
  @HttpCode(200)
  login(@Body() dto: DeviceLoginDto, @Req() req: Request) {
    return this.devices.login(dto, { ip: req.ip, userAgent: req.header("user-agent") });
  }

  @Public()
  @UseGuards(DeviceRequestGuard)
  @Post("device/refresh")
  @HttpCode(200)
  refresh(@Body() dto: DeviceRefreshDto) {
    return this.devices.refresh(dto);
  }

  @Public()
  @UseGuards(DeviceRequestGuard)
  @Post("device/logout")
  @HttpCode(204)
  logout(@Body() dto: DeviceRefreshDto) {
    return this.devices.logout(dto);
  }

  @Get("devices")
  list(@CurrentUser() user: AuthUser) {
    return this.devices.list(user);
  }

  @Delete("devices")
  @HttpCode(204)
  logoutAll(@CurrentUser() user: AuthUser) {
    return this.devices.revokeAll(user.id);
  }

  @Delete("devices/:id")
  @HttpCode(204)
  logoutOne(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.devices.revoke(user.id, id);
  }
}
