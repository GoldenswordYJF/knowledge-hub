import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { clampLimit, decodeCursor, encodeCursor, envelope, filtersHash } from "../common/cursor";
import { RetentionService } from "../retention/retention.service";
import { AclService } from "./acl.service";
import { PagesService } from "./pages.service";
import {
  BulkPageIdsDto,
  CreatePageDto,
  MovePageDto,
  PatchPageDto,
  SaveContentDto,
  SetAclDto,
} from "./dto";

@Controller()
export class PagesController {
  constructor(
    private readonly pages: PagesService,
    private readonly acl: AclService,
    private readonly retention: RetentionService,
  ) {}

  @Get("spaces/:id/pages")
  async list(
    @CurrentUser() user: AuthUser,
    @Param("id") spaceId: string,
    @Query("parentId") parentId?: string,
    @Query("flat") flat?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
    @Query("sort") sort?: string,
  ) {
    const isFlat = flat === "1";
    const byCreated = sort === "created";
    if (sort && !byCreated) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "sort 仅支持 created" });
    }
    const lim = clampLimit(limit);
    const f = filtersHash({
      spaceId,
      parentId: isFlat ? null : parentId ?? null,
      flat: isFlat,
      sort: byCreated ? "created" : "position",
    });
    const expect = { u: user.id, f, s: "pages", d: byCreated ? ("desc" as const) : ("asc" as const) };
    const k = cursor ? decodeCursor(cursor, expect, byCreated ? ["createdAt", "id"] : ["position", "id"]) : null;
    if (k) {
      const bad =
        byCreated
          ? typeof k.createdAt !== "string" || Number.isNaN(Date.parse(k.createdAt)) || typeof k.id !== "string"
          : typeof k.position !== "number" || typeof k.id !== "string";
      if (bad) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "游标无效或已失效" });
    }
    const rows = await this.acl.listVisiblePages(user, spaceId, parentId ?? null, {
      limit: lim + 1,
      flat: isFlat,
      sort: byCreated ? "created" : "position",
      after: k
        ? byCreated
          ? { createdAt: k.createdAt as string, id: k.id as string }
          : { position: k.position as number, id: k.id as string }
        : undefined,
    });
    return envelope(rows, lim, (last) =>
      encodeCursor({
        ...expect,
        k: byCreated
          ? { createdAt: new Date(last.createdAt).toISOString(), id: last.id }
          : { position: last.position, id: last.id },
      }),
    );
  }

  @Post("pages")
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePageDto) {
    return this.pages.create(user, dto);
  }

  @Get("pages/:id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.pages.get(user, id);
  }

  /** 回收站内容浏览：已删页正常接口按不存在处理，这里按空间角色只读放行。 */
  @Get("pages/:id/trash-content")
  trashContent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.pages.getTrashed(user, id);
  }

  @Put("pages/:id/content")
  saveContent(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body() dto: SaveContentDto,
    @Headers("if-match") ifMatch?: string,
  ) {
    return this.pages.saveContent(user, id, dto, ifMatch);
  }

  @Patch("pages/:id")
  patch(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body() dto: PatchPageDto,
    @Headers("if-match") ifMatch?: string,
  ) {
    return this.pages.patch(user, id, dto, ifMatch);
  }

  @Delete("pages/:id")
  remove(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.pages.remove(user, id);
  }

  @Post("spaces/:id/pages/bulk-delete")
  bulkRemove(@CurrentUser() user: AuthUser, @Param("id") spaceId: string, @Body() dto: BulkPageIdsDto) {
    return this.acl.softDeleteMany(user, spaceId, dto.ids);
  }

  @Get("spaces/:id/trash")
  trash(@CurrentUser() user: AuthUser, @Param("id") spaceId: string) {
    return this.acl.listTrash(user, spaceId);
  }

  @Post("pages/bulk-restore")
  bulkRestore(@CurrentUser() user: AuthUser, @Body() dto: BulkPageIdsDto) {
    return this.acl.restoreMany(user, dto.ids);
  }

  /** 回收站内彻底删除：不等保留期，直接物理清理整棵子树（含对象字节）。 */
  @Post("pages/bulk-purge")
  async bulkPurge(@CurrentUser() user: AuthUser, @Body() dto: BulkPageIdsDto) {
    await this.acl.assertTrashEditable(user, dto.ids);
    return this.retention.purgeByIds(dto.ids);
  }

  @Post("pages/:id/move")
  move(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() dto: MovePageDto) {
    return this.acl.move(user, id, dto.parentId ?? null, dto.position ?? 0);
  }

  @Get("pages/:id/acl")
  listAcl(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.pages.listAcl(user, id);
  }

  @Put("pages/:id/acl")
  setAcl(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() dto: SetAclDto) {
    return this.pages.setAcl(user, id, dto);
  }
}
