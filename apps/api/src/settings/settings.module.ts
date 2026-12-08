import { Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { ClientConfigController } from "./client-config.controller";
import { SettingsController } from "./settings.controller";
import { SettingsService } from "./settings.service";

@Module({
  imports: [StorageModule],
  controllers: [SettingsController, ClientConfigController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}