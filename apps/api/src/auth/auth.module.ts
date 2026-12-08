import { Module } from "@nestjs/common";
import { SpacesModule } from "../spaces/spaces.module";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { DevicesController } from "./devices.controller";
import { DeviceAuthService } from "./devices.service";
import { LoginRateLimitGuard } from "../common/guards/login-rate-limit.guard";

@Module({
  imports: [SpacesModule],
  controllers: [AuthController, DevicesController],
  providers: [AuthService, DeviceAuthService, LoginRateLimitGuard],
  exports: [AuthService],
})
export class AuthModule {}
