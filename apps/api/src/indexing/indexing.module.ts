import { Module } from "@nestjs/common";
import { IndexingService } from "./indexing.service";
import { ModelModule } from "../model/model.module";
import { NotificationsModule } from "../notifications/notifications.module";

@Module({
  imports: [ModelModule, NotificationsModule],
  providers: [IndexingService],
  exports: [IndexingService],
})
export class IndexingModule {}
