import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { PrismaModule } from "./prisma/prisma.module";
import { AuthModule } from "./auth/auth.module";
import { SpacesModule } from "./spaces/spaces.module";
import { AdminModule } from "./admin/admin.module";
import { InvitesModule } from "./invites/invites.module";
import { PagesModule } from "./pages/pages.module";
import { UploadsModule } from "./uploads/uploads.module";
import { JobsModule } from "./jobs/jobs.module";
import { SearchModule } from "./search/search.module";
import { AiModule } from "./ai/ai.module";
import { SettingsModule } from "./settings/settings.module";
import { HealthModule } from "./health/health.module";
import { BackupModule } from "./backup/backup.module";
import { RetentionModule } from "./retention/retention.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { ApprovalsModule } from "./approvals/approvals.module";
import { CrawlsModule } from "./crawls/crawls.module";
import { GraphModule } from "./graph/graph.module";
import { KnowledgeModule } from "./knowledge/knowledge.module";
import { TopicsModule } from "./topics/topics.module";
import { SecretaryModule } from "./secretary/secretary.module";
import { SyncModule } from "./sync/sync.module";
import { AuthGuard } from "./common/guards/auth.guard";
import { CsrfGuard } from "./common/guards/csrf.guard";
import { RolesGuard } from "./common/guards/roles.guard";

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    SpacesModule,
    AdminModule,
    InvitesModule,
    PagesModule,
    UploadsModule,
    JobsModule,
    SearchModule,
    AiModule,
    SettingsModule,
    HealthModule,
    BackupModule,
    RetentionModule,
    NotificationsModule,
    ApprovalsModule,
    CrawlsModule,
    GraphModule,
    KnowledgeModule,
    TopicsModule,
    SecretaryModule,
    SyncModule,
  ],
  providers: [
    // 顺序敏感：先鉴权（注入 req.user），再 CSRF，再角色。
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule {}
