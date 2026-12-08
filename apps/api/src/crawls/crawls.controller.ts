import { Body, Controller, HttpCode, HttpStatus, Post } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { CreateClipDto, CreateCrawlDto } from "./crawls.dto";
import { CrawlsService } from "./crawls.service";

@Controller()
export class CrawlsController {
  constructor(private readonly crawls: CrawlsService) {}

  /** 单条粘贴（FR-C5）；与批量抓取同一实现，只是入参少一层数组。 */
  @Post("clips")
  @HttpCode(HttpStatus.ACCEPTED)
  clip(@CurrentUser() user: AuthUser, @Body() dto: CreateClipDto) {
    return this.crawls.submit(user, { spaceId: dto.spaceId, parentId: dto.parentId, urls: [dto.url] });
  }

  /** 指定链接批量抓取（FR-C6）；不做递归/系列跟进。 */
  @Post("crawls")
  @HttpCode(HttpStatus.ACCEPTED)
  batch(@CurrentUser() user: AuthUser, @Body() dto: CreateCrawlDto) {
    return this.crawls.submit(user, { spaceId: dto.spaceId, parentId: dto.parentId, urls: dto.urls });
  }
}