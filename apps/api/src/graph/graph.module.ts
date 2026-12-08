import { Module } from "@nestjs/common";
import { PagesModule } from "../pages/pages.module";
import { SettingsModule } from "../settings/settings.module";
import { GraphController } from "./graph.controller";
import { GraphService } from "./graph.service";

@Module({
  imports: [PagesModule, SettingsModule],
  controllers: [GraphController],
  providers: [GraphService],
  exports: [GraphService],
})
export class GraphModule {}