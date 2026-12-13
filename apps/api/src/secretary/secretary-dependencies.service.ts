import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { wouldCreateCycle } from "./secretary-validate";

@Injectable()
export class SecretaryDependenciesService {
  constructor(private readonly prisma: PrismaService) {}

  async summary(userId: string, taskId: string) {
    const [dependsOn, blocks] = await Promise.all([
      this.prisma.secretaryTaskDep.findMany({
        where: { taskId, dependsOn: { userId, deletedAt: null } },
        include: { dependsOn: { select: { id: true, title: true, status: true, dueAt: true } } },
      }),
      this.prisma.secretaryTaskDep.findMany({
        where: { dependsOnId: taskId, task: { userId, deletedAt: null } },
        include: { task: { select: { id: true, title: true, status: true, dueAt: true } } },
      }),
    ]);
    return { dependsOn: dependsOn.map((d) => d.dependsOn), blocks: blocks.map((d) => d.task) };
  }

  async openPredecessors(userId: string, taskId: string) {
    return this.prisma.secretaryTask.findMany({
      where: {
        userId,
        deletedAt: null,
        status: { notIn: ["done", "cancelled"] },
        blocks: { some: { taskId } },
      },
      select: { id: true, title: true },
      orderBy: { createdAt: "asc" },
    });
  }

  private async edges(userId: string): Promise<Array<[string, string]>> {
    const rows = await this.prisma.secretaryTaskDep.findMany({
      where: { task: { userId, deletedAt: null }, dependsOn: { userId, deletedAt: null } },
      select: { taskId: true, dependsOnId: true },
    });
    return rows.map((r) => [r.taskId, r.dependsOnId]);
  }

  async replace(userId: string, taskId: string, dependsOn: string[]) {
    const task = await this.prisma.secretaryTask.findFirst({
      where: { id: taskId, userId, deletedAt: null },
      select: { id: true },
    });
    if (!task) throw new NotFoundException({ code: "NOT_FOUND", message: "任务不存在" });
    const unique = [...new Set(dependsOn)];
    if (unique.length > 50) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "前置任务不能超过 50 个" });
    if (unique.includes(taskId)) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "不能依赖自身" });
    const found = await this.prisma.secretaryTask.findMany({
      where: { id: { in: unique }, userId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) throw new NotFoundException({ code: "NOT_FOUND", message: "前置任务不存在" });
    // replace 会重写 taskId 的全部出边，故环检测须排除它现有的出边：
    // 否则库里已有的脏环（历史并发写入/手工 SQL）会让每次 PUT 都 409，UI 再也无法自愈。
    const existing = (await this.edges(userId)).filter(([from]) => from !== taskId);
    if (wouldCreateCycle(existing, taskId, unique)) {
      throw new ConflictException({ code: "SECRETARY_CYCLE", message: "依赖关系会形成环" });
    }
    const current = await this.prisma.secretaryTaskDep.findMany({
      where: { taskId },
      select: { dependsOnId: true },
    });
    const currentIds = new Set(current.map((r) => r.dependsOnId));
    const toAdd = unique.filter((id) => !currentIds.has(id));
    const toRemove = [...currentIds].filter((id) => !unique.includes(id));
    await this.prisma.$transaction([
      this.prisma.secretaryTaskDep.deleteMany({ where: { taskId, dependsOnId: { in: toRemove } } }),
      ...(toAdd.length
        ? [
            this.prisma.secretaryTaskDep.createMany({
              data: toAdd.map((id) => ({ taskId, dependsOnId: id })),
              skipDuplicates: true,
            }),
          ]
        : []),
    ]);
    return this.summary(userId, taskId);
  }
}
