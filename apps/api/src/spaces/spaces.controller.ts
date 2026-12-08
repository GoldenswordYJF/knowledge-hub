import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { RequireSpaceRole, SpaceRoleGuard } from "./space-role";
import { SpacesService } from "./spaces.service";
import { AddMemberDto, CreateSpaceDto, UpdateMemberDto, UpdateSpaceDto } from "./dto";

@Controller("spaces")
@UseGuards(SpaceRoleGuard)
export class SpacesController {
  constructor(private readonly spaces: SpacesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query("archived") archived?: string) {
    return this.spaces.listMine(user, { archived: archived === "1" || archived === "true" });
  }

  @RequireSysadmin()
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateSpaceDto) {
    return this.spaces.create(user, dto);
  }

  /** 随手贴收件箱：幂等返回当前用户的私有空间（不走空间管理员限制）。 */
  @Post("inbox")
  inbox(@CurrentUser() user: AuthUser) {
    return this.spaces.ensureInbox(user);
  }

  @RequireSpaceRole("viewer")
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.spaces.get(user, id);
  }

  @RequireSpaceRole("admin")
  @Patch(":id")
  update(@Param("id") id: string, @Body() dto: UpdateSpaceDto) {
    return this.spaces.update(id, dto);
  }

  @RequireSpaceRole("viewer")
  @Get(":id/members")
  members(@Param("id") id: string) {
    return this.spaces.members(id);
  }

  @RequireSpaceRole("admin")
  @Post(":id/members")
  addMember(@Param("id") id: string, @Body() dto: AddMemberDto) {
    return this.spaces.addMember(id, dto);
  }

  @RequireSpaceRole("admin")
  @Patch(":id/members/:userId")
  updateMember(
    @Param("id") id: string,
    @Param("userId") userId: string,
    @Body() dto: UpdateMemberDto,
  ) {
    return this.spaces.updateMember(id, userId, dto);
  }

  @RequireSpaceRole("admin")
  @Delete(":id/members/:userId")
  removeMember(@Param("id") id: string, @Param("userId") userId: string) {
    return this.spaces.removeMember(id, userId);
  }
}
