import { Module } from "@nestjs/common";
import { ModelModule } from "../model/model.module";
import { TopicsController } from "./topics.controller";
import { TopicProducer } from "./topic.producer";
import { TopicService } from "./topic.service";

@Module({
  imports: [ModelModule],
  controllers: [TopicsController],
  providers: [TopicService, TopicProducer],
  exports: [TopicService, TopicProducer],
})
export class TopicsModule {}
