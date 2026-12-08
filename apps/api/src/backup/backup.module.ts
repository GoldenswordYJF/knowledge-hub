import { Module } from "@nestjs/common";
import { QueueModule } from "../queue/queue.module";
import { BackupController } from "./backup.controller";
import { BackupService } from "./backup.service";

@Module({
  imports: [QueueModule],
  controllers: [BackupController],
  providers: [BackupService],
})
export class BackupModule {}