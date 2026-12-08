import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import {
  CreateProviderDto,
  DiscoverDto,
  UpdateProviderDto,
} from "./providers.dto";
import { ProvidersService } from "./providers.service";

@Controller("admin/providers")
@RequireSysadmin()
export class ProvidersController {
  constructor(private readonly providers: ProvidersService) {}

  @Get()
  list() {
    return this.providers.list();
  }

  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateProviderDto,
    @Headers("x-request-id") requestId?: string,
  ) {
    return this.providers.create(dto, user.id, requestId);
  }

  @Post("discover")
  @HttpCode(200)
  discover(
    @CurrentUser() user: AuthUser,
    @Body() dto: DiscoverDto,
    @Headers("x-request-id") requestId?: string,
  ) {
    return this.providers.discover(dto, user.id, requestId);
  }

  @Patch(":id")
  update(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body() dto: UpdateProviderDto,
    @Headers("x-request-id") requestId?: string,
  ) {
    return this.providers.update(id, dto, user.id, requestId);
  }

  @Delete(":id")
  remove(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return this.providers.remove(id, user.id, requestId);
  }

  @Post(":id/test")
  test(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Query("refresh") refresh: string | undefined,
    @Headers("x-request-id") requestId?: string,
  ) {
    return this.providers.test(id, refresh === "true", user.id, requestId);
  }
}