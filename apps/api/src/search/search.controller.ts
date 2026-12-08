import { Controller, Get, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { SearchService } from "./search.service";
import { SearchQueryDto, SuggestQueryDto } from "./dto";

@Controller()
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get("search/suggest")
  suggest(@CurrentUser() user: AuthUser, @Query() dto: SuggestQueryDto) {
    return this.searchService.suggest(user, dto.q);
  }

  @Get("search")
  search(@CurrentUser() user: AuthUser, @Query() dto: SearchQueryDto) {
    return this.searchService.search(user, dto);
  }
}