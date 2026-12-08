import { ConflictException, Injectable } from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { BackupProducer } from "../queue/backup.producer";
import type { AuthUser } from "../common/auth-context";
import type { CreateBackupDto, ListBackupsDto } from "./backup.dto";

const BACKUP_SELECT = {
  id: true,
  kind: true,
  status: true,
  manifest: true,
  storagePath: true,
  errorMessage: true,
  startedAt: true,
  finishedAt: true,
  creator: { select: { name: true, email: true } },
} as const;

@Injectable()
export class BackupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly producer: BackupProducer,
  ) {}

  list(dto: ListBackupsDto) {
    return this.prisma.backup.findMany({
      select: BACKUP_SELECT,
      orderBy: { startedAt: "desc" },
      take: dto.limit ?? 20,
    });
  }

  /** 同时只允许一个备份：并发 pg_dump 会拖慢库且产物无法对齐同一时刻。 */
  async create(user: AuthUser, dto: CreateBackupDto) {
    const running = await this.prisma.backup.findFirst({
      where: { status: "running" },
      select: { id: true, startedAt: true },
    });
    if (running) {
      throw new ConflictException(`已有备份进行中（${running.id}），请稍后再试`);
    }

    const kind = dto.kind ?? "manual";
    const id = uuidv7();
    const backup = await this.prisma.backup.create({
      data: { id, kind, status: "running", createdBy: user.id },
      select: BACKUP_SELECT,
    });
    await this.producer.enqueue({ backupId: id, kind });
    return backup;
  }

  /** 升级门禁：最近一次备份必须成功（设计 7.3「备份失败，暂缓升级」）。ui/升级流程读取此判断。 */
  async latestSuccess() {
    return this.prisma.backup.findFirst({
      where: { status: "success" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, finishedAt: true, storagePath: true },
    });
  }
}