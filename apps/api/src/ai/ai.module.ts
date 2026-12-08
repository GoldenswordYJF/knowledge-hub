import { Module } from "@nestjs/common";
import { PagesModule } from "../pages/pages.module";
import { SearchModule } from "../search/search.module";
import { ModelModule } from "../model/model.module";
import { StorageModule } from "../storage/storage.module";
import { AiController } from "./ai.controller";
import { AiService } from "./ai.service";
import { AiStreamService } from "./ai-stream.service";
import { DocumentDiagramController } from "./document-diagram.controller";
import { DocumentDiagramService } from "./document-diagram.service";
import { PageTitleController } from "./page-title.controller";
import { PageTitleService } from "./page-title.service";

@Module({
  imports: [PagesModule, SearchModule, ModelModule, StorageModule],
  controllers: [AiController, DocumentDiagramController, PageTitleController],
  providers: [AiService, AiStreamService, DocumentDiagramService, PageTitleService],
})
export class AiModule {}