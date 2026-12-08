import { Body, Controller, Get, HttpCode, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { CreateBackupDto, ListBackupsDto } from "./backup.dto";
import { BackupService } from "./backup.service";

/** 备份列表/触发（设计 04 §5.10）：仅系统管理员；执行在 Worker。 */
@Controller("admin/backups")
@RequireSysadmin()
export class BackupController {
  constructor(private readonly backups: BackupService) {}

  @Get()
  list(@Query() dto: ListBackupsDto) {
    return this.backups.list(dto);
  }

  @Post()
  @HttpCode(202)
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBackupDto) {
    return this.backups.create(user, dto);
  }
}