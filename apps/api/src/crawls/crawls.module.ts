import { Module } from "@nestjs/common";
import { JobsModule } from "../jobs/jobs.module";
import { PagesModule } from "../pages/pages.module";
import { SettingsModule } from "../settings/settings.module";
import { CrawlsController } from "./crawls.controller";
import { CrawlsService } from "./crawls.service";

@Module({
  imports: [JobsModule, PagesModule, SettingsModule],
  controllers: [CrawlsController],
  providers: [CrawlsService],
})
export class CrawlsModule {}