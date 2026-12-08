import { Module } from "@nestjs/common";
import { ModelModule } from "../model/model.module";
import { PagesModule } from "../pages/pages.module";
import { KnowledgeController } from "./knowledge.controller";
import { KnowledgeProducer } from "./knowledge.producer";
import { KnowledgeOntologyService } from "./knowledge-ontology.service";
import { KnowledgeQueryService } from "./knowledge-query.service";
import { KnowledgeService } from "./knowledge.service";

@Module({
  imports: [ModelModule, PagesModule],
  controllers: [KnowledgeController],
  providers: [KnowledgeService, KnowledgeOntologyService, KnowledgeQueryService, KnowledgeProducer],
  exports: [KnowledgeService, KnowledgeProducer],
})
export class KnowledgeModule {}
