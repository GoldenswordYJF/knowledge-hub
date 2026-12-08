import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { AppendCrawlWhitelistDto, PatchSettingsDto } from "./settings.dto";
import { SettingsService } from "./settings.service";

/** 系统参数（设计 04 §5.10）：分组读取，保存即生效；仅系统管理员。 */
@Controller("admin/settings")
@RequireSysadmin()
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get() {
    return this.settings.get();
  }

  @Patch()
  patch(@CurrentUser() user: AuthUser, @Body() dto: PatchSettingsDto) {
    return this.settings.patch(user, dto);
  }

  @Post("crawl-whitelist")
  @HttpCode(HttpStatus.OK)
  appendCrawlWhitelist(@CurrentUser() user: AuthUser, @Body() dto: AppendCrawlWhitelistDto) {
    return this.settings.appendCrawlWhitelist(user, dto.hosts);
  }
}