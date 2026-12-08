import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { ApprovalsService } from "./approvals.service";
import {
  ApproveApprovalDto,
  CreateApprovalDto,
  RejectApprovalDto,
  RevokeApprovalDto,
} from "./approvals.dto";

@Controller("approvals")
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get("options")
  options(@CurrentUser() user: AuthUser) {
    return this.approvals.options(user);
  }

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query("status") status?: string,
    @Query("type") type?: string,
    @Query("mine") mine?: string,
  ) {
    return this.approvals.list(user, {
      ...(status ? { status } : {}),
      ...(type ? { type } : {}),
      mine: mine === "1" || mine === "true",
    });
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.approvals.get(user, id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateApprovalDto) {
    return this.approvals.create(user, dto);
  }

  @Post(":id/approve")
  approve(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: ApproveApprovalDto,
  ) {
    return this.approvals.approve(user, id, dto.comment);
  }

  @Post(":id/reject")
  reject(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: RejectApprovalDto,
  ) {
    return this.approvals.reject(user, id, dto.comment);
  }

  @Post(":id/cancel")
  cancel(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: ApproveApprovalDto,
  ) {
    return this.approvals.cancel(user, id, dto.comment);
  }

  @Post(":id/revoke")
  revoke(
    @CurrentUser() user: AuthUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() dto: RevokeApprovalDto,
  ) {
    return this.approvals.revoke(user, id, dto.comment);
  }
}