import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { SecretaryAiService } from "./secretary-ai.service";
import { SecretaryDependenciesService } from "./secretary-dependencies.service";
import { SecretaryService } from "./secretary.service";
import { BulkDto, CreateSecretaryTaskDto, DecomposeDto, DependenciesDto, ExtractDto, PatchSecretaryTaskDto } from "./secretary.dto";

@Controller("secretary")
export class SecretaryController {
  constructor(
    private readonly tasks: SecretaryService,
    private readonly deps: SecretaryDependenciesService,
    private readonly ai: SecretaryAiService,
  ) {}

  @Get("tasks")
  list(
    @CurrentUser() user: AuthUser,
    @Query("status") status?: string,
    @Query("due") due?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
    @Query("tz") tz?: string,
  ) {
    return this.tasks.list(user, { status, due, limit, cursor, tz });
  }

  @Get("tasks/:id")
  detail(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.tasks.detail(user, id);
  }

  @Post("tasks")
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateSecretaryTaskDto) {
    return this.tasks.create(user, dto);
  }

  @Patch("tasks/:id")
  patch(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string, @Body() dto: PatchSecretaryTaskDto) {
    return this.tasks.patch(user, id, dto);
  }

  @Delete("tasks/:id")
  remove(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.tasks.remove(user, id);
  }

  @Put("tasks/:id/dependencies")
  replaceDependencies(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: DependenciesDto,
  ) {
    return this.deps.replace(user.id, id, dto.dependsOn);
  }

  @Post("tasks/extract")
  @HttpCode(HttpStatus.OK)
  extract(@CurrentUser() user: AuthUser, @Body() dto: ExtractDto) {
    return this.ai.extract(user, dto);
  }

  @Post("tasks/:id/decompose")
  @HttpCode(HttpStatus.OK)
  decompose(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: DecomposeDto,
  ) {
    return this.ai.decompose(user, id, dto);
  }

  @Post("tasks/bulk")
  bulk(@CurrentUser() user: AuthUser, @Body() dto: BulkDto) {
    return this.ai.bulk(user, dto);
  }
}
