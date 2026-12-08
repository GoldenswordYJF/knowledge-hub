import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RateLimitGuard } from "../common/guards/rate-limit.guard";
import { SuggestTitleDto } from "./page-title.dto";
import { PageTitleService } from "./page-title.service";

/** 推荐标题会真实调用模型，单独限流 6/分/用户，不占问答的 10/分窗口。 */
const SuggestTitleRateLimit = RateLimitGuard({ name: "ai-title", max: 6, windowSeconds: 60, keyBy: "user" });

@ApiTags("ai")
@Controller("ai")
export class PageTitleController {
  constructor(private readonly titles: PageTitleService) {}

  @Post("suggest-title")
  @UseGuards(SuggestTitleRateLimit)
  @ApiOperation({
    summary: "根据正文推荐文档标题",
    description: "需该文档编辑权限；优先用索引分块做节选，未索引时回落到正文内容；模型路由 assist → chat 回落。",
  })
  suggest(@CurrentUser() user: AuthUser, @Body() dto: SuggestTitleDto) {
    return this.titles.suggest(user, dto.pageId);
  }
}
