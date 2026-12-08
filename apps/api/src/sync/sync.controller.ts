import { Body, Controller, Get, HttpCode, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { SyncBootstrapDto } from "./dto";
import { SyncService } from "./sync.service";

/** 离线增量同步（契约 04 §5.11，M2-A A.5）。 */
@Controller("sync")
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post("bootstrap")
  @HttpCode(200)
  bootstrap(@CurrentUser() user: AuthUser, @Body() dto: SyncBootstrapDto) {
    return this.sync.bootstrap(user, dto);
  }

  @Get("changes")
  changes(
    @CurrentUser() user: AuthUser,
    @Query("spaceId") spaceId: string,
    @Query("cursor") cursor?: string,
    @Query("updatedSince") updatedSince?: string,
    @Query("limit") limit?: string,
  ) {
    return this.sync.changes(user, spaceId, cursor, updatedSince, limit);
  }
}