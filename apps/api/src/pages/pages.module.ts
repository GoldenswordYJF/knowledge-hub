import { Module } from "@nestjs/common";
import { PagesController } from "./pages.controller";
import { PagesService } from "./pages.service";
import { AclService } from "./acl.service";
import { IndexingModule } from "../indexing/indexing.module";
import { QueueModule } from "../queue/queue.module";
import { JobsModule } from "../jobs/jobs.module";
import { RetentionModule } from "../retention/retention.module";
import { SettingsModule } from "../settings/settings.module";

@Module({
  imports: [IndexingModule, QueueModule, JobsModule, RetentionModule, SettingsModule],
  controllers: [PagesController],
  providers: [PagesService, AclService],
  exports: [AclService, PagesService],
})
export class PagesModule {}
