import { Module } from "@nestjs/common";
import { PagesModule } from "../pages/pages.module";
import { ModelModule } from "../model/model.module";
import { SearchController } from "./search.controller";
import { SearchService } from "./search.service";

@Module({
  imports: [PagesModule, ModelModule],
  controllers: [SearchController],
  providers: [SearchService],
  exports: [SearchService],
})
export class SearchModule {}