import { Body, Controller, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { JobsService } from "./jobs.service";
import { ListJobsDto, RebuildIndexDto } from "./dto";

@Controller()
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Get("jobs")
  list(@CurrentUser() user: AuthUser, @Query() dto: ListJobsDto) {
    return this.jobs.list(user, dto);
  }

  @Get("jobs/:id")
  detail(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.jobs.detail(user, id);
  }

  @Post("jobs/:id/retry")
  @HttpCode(200)
  retry(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.jobs.retry(user, id);
  }

  @Post("jobs/:id/cancel")
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.jobs.cancel(user, id);
  }

  /** 重建索引（page/space/all）：写入暂存版本，完成后原子翻转（验收 7.7 第 9 行）。 */
  @Post("admin/index/rebuild")
  rebuild(@CurrentUser() user: AuthUser, @Body() dto: RebuildIndexDto) {
    return this.jobs.rebuild(user, dto);
  }

  @Post("admin/pages/:id/rebuild-index")
  rebuildPage(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() dto: RebuildIndexDto) {
    return this.jobs.rebuild(user, { ...dto, scope: "page", pageId: id });
  }
}
