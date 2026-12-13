import { Module } from "@nestjs/common";
import { ModelModule } from "../model/model.module";
import { SecretaryController } from "./secretary.controller";
import { SecretaryService } from "./secretary.service";
import { SecretaryDependenciesService } from "./secretary-dependencies.service";
import { SecretaryAiService } from "./secretary-ai.service";

@Module({
  imports: [ModelModule],
  controllers: [SecretaryController],
  providers: [SecretaryService, SecretaryDependenciesService, SecretaryAiService],
  exports: [SecretaryService],
})
export class SecretaryModule {}
