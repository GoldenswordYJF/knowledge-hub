import { Body, Controller, Delete, HttpCode, Param, Post } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { PushService } from "./push.service";
import { RegisterPushDeviceDto } from "./dto";

@Controller("notifications/push")
export class PushController {
  constructor(private readonly push: PushService) {}

  @Post("devices")
  @HttpCode(200)
  register(@CurrentUser() user: AuthUser, @Body() dto: RegisterPushDeviceDto) {
    return this.push.register(user, dto);
  }

  @Delete("devices/:deviceId")
  @HttpCode(204)
  unregister(@CurrentUser() user: AuthUser, @Param("deviceId") deviceId: string) {
    return this.push.unregister(user, deviceId);
  }
}