// M0/M1-A 引导种子（幂等）：默认 Provider、全局路由、系统参数、引导管理员。
// 运行：prisma db seed（package.json#prisma.seed = tsx prisma/seed.ts），需 DATABASE_URL。
// 忠实于 docs/design/05-数据库设计.md 6.10。
import { PrismaClient } from "@prisma/client";
import argon2 from "argon2";
import { uuidv7 } from "@kh/shared";
import { env } from "../src/config/env";

const prisma = new PrismaClient();

async function upsertAdmin() {
  if (!env.bootstrapAdmin.password) {
    console.log("[seed] 跳过管理员：BOOTSTRAP_ADMIN_PASSWORD 未设置");
    return;
  }
  const hash = await argon2.hash(env.bootstrapAdmin.password, { type: argon2.argon2id });
  await prisma.user.upsert({
    where: { email: env.bootstrapAdmin.email },
    update: {},
    create: {
      id: uuidv7(),
      email: env.bootstrapAdmin.email,
      name: "Admin",
      passwordHash: hash,
      isSystemAdmin: true,
      kind: "member",
      status: "active",
    },
  });
  console.log(`[seed] 管理员就绪：${env.bootstrapAdmin.email}`);
}

async function seedProvidersAndRoutes() {
  const basalt = await prisma.modelProvider.upsert({
    where: { name: "local-basalt" },
    update: { baseUrl: env.chat.baseUrl, models: [env.chat.model] },
    create: {
      id: uuidv7(),
      name: "local-basalt",
      kind: "chat",
      baseUrl: env.chat.baseUrl,
      models: [env.chat.model],
    },
  });
  const embed = await prisma.modelProvider.upsert({
    where: { name: "local-embed" },
    update: { baseUrl: env.embed.baseUrl, models: [env.embed.model] },
    create: {
      id: uuidv7(),
      name: "local-embed",
      kind: "embedding",
      baseUrl: env.embed.baseUrl,
      models: [env.embed.model],
    },
  });

  const routes = [
    { purpose: "chat", providerId: basalt.id, model: env.chat.model },
    { purpose: "embedding", providerId: embed.id, model: env.embed.model },
  ] as const;
  for (const r of routes) {
    await prisma.modelRoute.upsert({
      where: {
        scopeType_scopeId_purpose: { scopeType: "global", scopeId: "", purpose: r.purpose },
      },
      update: { providerId: r.providerId, model: r.model },
      create: {
        id: uuidv7(),
        scopeType: "global",
        scopeId: "",
        purpose: r.purpose,
        providerId: r.providerId,
        model: r.model,
      },
    });
  }
  console.log("[seed] Provider 与全局路由就绪（chat/embedding → local-*）");
}

async function seedSettings() {
  const defaults: Record<string, unknown> = {
    "registration": "closed",
    "upload.max_mb": 100,
    "crawl.whitelist": [],
    "public.require_approval": true,
    "retention.days": 30,
  };
  for (const [key, value] of Object.entries(defaults)) {
    await prisma.systemSetting.upsert({
      where: { key },
      update: {},
      create: { key, value: value as object },
    });
  }
  console.log(`[seed] 系统参数默认值就绪（${Object.keys(defaults).length} 项）`);
}

async function main() {
  await seedProvidersAndRoutes();
  await seedSettings();
  await upsertAdmin();
}

main()
  .catch((e) => {
    console.error("[seed] 失败：", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
