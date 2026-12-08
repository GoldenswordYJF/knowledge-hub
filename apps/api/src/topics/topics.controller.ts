import { Body, Controller, Post } from "@nestjs/common";
import { IsOptional, IsUUID } from "class-validator";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { TopicService } from "./topic.service";

class TopicMergeDto {
  @IsUUID()
  topicId!: string;
}

class TopicRebuildDto {
  @IsOptional()
  @IsUUID()
  spaceId?: string;
}

class TopicSpaceDto {
  @IsUUID()
  spaceId!: string;
}

@Controller()
export class TopicsController {
  constructor(private readonly topics: TopicService) {}

  /** 合并候选由抽取自动提出，这里只放行/否决，不让模型自己连线。 */
  @Post("admin/topics/merge/confirm")
  @RequireSysadmin()
  confirm(@Body() dto: TopicMergeDto) {
    return this.topics.confirmMerge(dto.topicId);
  }

  @Post("admin/topics/merge/reject")
  @RequireSysadmin()
  reject(@Body() dto: TopicMergeDto) {
    return this.topics.rejectMerge(dto.topicId);
  }

  /** 只重算边与候选，不重新调用模型抽取话题。 */
  @Post("admin/topics/rebuild")
  @RequireSysadmin()
  rebuild(@Body() dto: TopicRebuildDto) {
    return dto.spaceId ? this.topics.rebuild(dto.spaceId).then((edges) => ({ spaces: 1, edges })) : this.topics.rebuildAll();
  }

  /** 让某空间的脏行立刻可派（全量重跑从这里的节奏控制）。 */
  @Post("admin/topics/extract")
  @RequireSysadmin()
  extract(@Body() dto: TopicSpaceDto) {
    return this.topics.requestSpace(dto.spaceId);
  }

  /** 补抽：给在册但从未挂脏的页面播种，不带 spaceId 即全库。 */
  @Post("admin/topics/backfill")
  @RequireSysadmin()
  backfill(@Body() dto: TopicRebuildDto) {
    return this.topics.backfill(dto.spaceId ? { spaceId: dto.spaceId } : undefined);
  }
}
