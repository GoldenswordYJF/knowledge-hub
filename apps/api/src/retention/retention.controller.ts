import { Controller, HttpCode, Post } from "@nestjs/common";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { RetentionService } from "./retention.service";

/** 手动触发保留期清理（自动化在 Worker 每日执行；此端点便于运维与验收）。 */
@Controller("admin/retention")
@RequireSysadmin()
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Post("purge")
  @HttpCode(200)
  purge() {
    return this.retention.purge();
  }
}