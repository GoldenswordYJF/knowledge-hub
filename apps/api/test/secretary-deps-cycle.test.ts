import test from "node:test";
import assert from "node:assert/strict";
import { SecretaryDependenciesService } from "../src/secretary/secretary-dependencies.service";
import type { PrismaService } from "../src/prisma/prisma.service";

type Edge = { taskId: string; dependsOnId: string };

const USER = "u1";
const tasks = ["A", "B", "C", "D"].map((id) => ({ id, userId: USER, title: id }));

/** 内存版 PrismaService 替身：只实现 dependencies 服务用到的表与动作。 */
function fakePrisma(edges: Edge[]) {
  const state = { edges: edges.map((e) => ({ ...e })) };
  const prisma = {
    secretaryTask: {
      findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
        tasks.find((t) => t.id === where.id && t.userId === where.userId) ?? null,
      findMany: async ({ where }: { where: { id: { in: string[] }; userId: string } }) =>
        tasks.filter((t) => where.id.in.includes(t.id) && t.userId === where.userId),
    },
    secretaryTaskDep: {
      findMany: async (args: {
        where?: { taskId?: string; dependsOnId?: string; task?: unknown; dependsOn?: unknown };
        select?: unknown;
        include?: { dependsOn?: unknown; task?: unknown };
      }) => {
        // 摘要查询：summary() 带 include，跑不了真实 join，直接回填被引用的任务对象
        if (args.include) {
          const rows = state.edges.filter((e) =>
            args.include?.dependsOn ? e.taskId === args.where?.taskId : e.dependsOnId === args.where?.dependsOnId,
          );
          const id = args.include.dependsOn ? "dependsOnId" : "taskId";
          return rows.map((e) => {
            const other = tasks.find((t) => t.id === (e[id as "taskId" | "dependsOnId"]));
            return args.include?.dependsOn ? { dependsOn: other } : { task: other };
          });
        }
        if (args.where?.taskId) return state.edges.filter((e) => e.taskId === args.where!.taskId);
        return state.edges;
      },
      deleteMany: async ({ where }: { where: { taskId: string; dependsOnId: { in: string[] } } }) => {
        const before = state.edges.length;
        state.edges = state.edges.filter(
          (e) => !(e.taskId === where.taskId && where.dependsOnId.in.includes(e.dependsOnId)),
        );
        return { count: before - state.edges.length };
      },
      createMany: async ({ data }: { data: Edge[] }) => {
        data.forEach((d) => state.edges.push({ ...d }));
        return { count: data.length };
      },
    },
    $transaction: async (ops: Array<Promise<unknown>>) => Promise.all(ops),
  };
  return { prisma: prisma as unknown as PrismaService, state };
}

const svc = (p: PrismaService) => new SecretaryDependenciesService(p);

test("库里已有脏环时，重写自己的出边仍能成功（自愈）", async () => {
  // A<->B 脏环：A 依赖 B、B 又依赖 A
  const { prisma, state } = fakePrisma([
    { taskId: "A", dependsOnId: "B" },
    { taskId: "B", dependsOnId: "A" },
  ]);
  const r = await svc(prisma).replace(USER, "A", ["C"]);
  assert.deepEqual(r.dependsOn.map((t) => t.id), ["C"]);
  assert.deepEqual(
    state.edges.map((e) => `${e.taskId}->${e.dependsOnId}`).sort(),
    ["A->C", "B->A"],
  );
});

test("清空脏环一端的依赖后，环消失", async () => {
  const { prisma, state } = fakePrisma([
    { taskId: "A", dependsOnId: "B" },
    { taskId: "B", dependsOnId: "A" },
  ]);
  const r = await svc(prisma).replace(USER, "A", []);
  assert.deepEqual(r.dependsOn, []);
  assert.deepEqual(state.edges.map((e) => `${e.taskId}->${e.dependsOnId}`), ["B->A"]);
});

test("真实的环仍被拒绝（检测不因排除自身出边而放宽）", async () => {
  // B 依赖 A；再让 A 依赖 B 就成环
  const { prisma } = fakePrisma([{ taskId: "B", dependsOnId: "A" }]);
  await assert.rejects(() => svc(prisma).replace(USER, "A", ["B"]), /依赖关系会形成环/);
});

test("自依赖直接 400", async () => {
  const { prisma } = fakePrisma([]);
  await assert.rejects(() => svc(prisma).replace(USER, "A", ["A"]), /不能依赖自身/);
});
