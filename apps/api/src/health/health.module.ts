import { Module } from "@nestjs/common";
import { QueueModule } from "../queue/queue.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { AdminHealthController, HealthController } from "./health.controller";
import { HealthService } from "./health.service";

@Module({
  imports: [QueueModule, NotificationsModule],
  controllers: [HealthController, AdminHealthController],
  providers: [HealthService],
})
export class HealthModule {}