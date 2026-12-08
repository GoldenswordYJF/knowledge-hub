import { Controller, Get, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { NotificationsService } from "./notifications.service";

@Controller("notifications")
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query("limit") limit?: string,
    @Query("unread") unread?: string,
    @Query("cursor") cursor?: string,
  ) {
    const n = limit === undefined ? undefined : Number(limit);
    return this.notifications.list(user.id, {
      ...(n !== undefined && Number.isFinite(n) ? { limit: n } : {}),
      unread: unread === "1" || unread === "true",
      ...(cursor ? { cursor } : {}),
    });
  }

  @Post(":id/read")
  read(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.notifications.markRead(user.id, id);
  }
}