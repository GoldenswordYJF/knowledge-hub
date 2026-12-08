import { Module } from "@nestjs/common";
import { PagesModule } from "../pages/pages.module";
import { IndexingModule } from "../indexing/indexing.module";
import { JobsModule } from "../jobs/jobs.module";
import { StorageModule } from "../storage/storage.module";
import { SettingsModule } from "../settings/settings.module";
import { UploadsController } from "./uploads.controller";
import { ObjectsController } from "./objects.controller";
import { UploadSessionController } from "./upload-session.controller";
import { UploadService } from "./upload.service";
import { UploadSessionService } from "./upload-session.service";
import { ObjectAccessService } from "./object-access.service";
import { IdempotencyStore } from "./idempotency.store";

@Module({
  imports: [PagesModule, IndexingModule, JobsModule, StorageModule, SettingsModule],
  controllers: [UploadsController, ObjectsController, UploadSessionController],
  providers: [UploadService, UploadSessionService, ObjectAccessService, IdempotencyStore],
  exports: [UploadSessionService],
})
export class UploadsModule {}
