import { Module } from "@nestjs/common";
import { PagesModule } from "../pages/pages.module";
import { SpacesController } from "./spaces.controller";
import { SpacesService } from "./spaces.service";
import { SpaceRoleGuard } from "./space-role";

@Module({
  imports: [PagesModule],
  controllers: [SpacesController],
  providers: [SpacesService, SpaceRoleGuard],
  exports: [SpacesService],
})
export class SpacesModule {}
