import { Controller, Get } from "@nestjs/common";
import { Public } from "../common/auth-context";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { HealthService } from "./health.service";

@Controller("health")
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /** 公开探活：DB/Redis/对象存储，不暴露地址与队列细节。 */
  @Public()
  @Get()
  check() {
    return this.health.publicChecks();
  }
}

/** 维护模式健康看板（设计 04 §5.10）：仅系统管理员。 */
@Controller("admin/health")
@RequireSysadmin()
export class AdminHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  check() {
    return this.health.adminChecks();
  }
}