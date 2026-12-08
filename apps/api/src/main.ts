import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import { env } from "./config/env";
import { PrismaService } from "./prisma/prisma.service";
import { AllExceptionsFilter } from "./common/all-exceptions.filter";
import { docsAccess } from "./common/docs-access.middleware";
import { legacyApiRewrite } from "./common/legacy-api.middleware";
import { requestId } from "./common/request-id.middleware";

// Prisma 将 BigInt 列（aclVersion/size）映射为 JS BigInt，默认无法 JSON 序列化。
(BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function () {
  return this.toString();
};

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { cors: false });
  app.use(cookieParser());
  app.use(requestId);
  app.use(legacyApiRewrite);
  app.getHttpAdapter().getInstance().set(
    "trust proxy",
    env.security.trustedProxyCidrs.length ? env.security.trustedProxyCidrs : false,
  );

  const prisma = app.get(PrismaService);
  app.use(docsAccess(prisma, env.docs.enabled));

  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  // 生产同域（Caddy 反代），开发放行本机前端。
  app.enableCors({
    origin: [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/, /^https?:\/\/10\.\d+\.\d+\.\d+(:\d+)?$/],
    credentials: true,
    exposedHeaders: ["X-Request-Id"],
  });

  const config = new DocumentBuilder()
    .setTitle("Knowledge Hub API")
    .setDescription("M1 Web 与 M2 移动端共享 API；根路径仅用于迁移期兼容。")
    .setVersion("1.0")
    .addServer("/api/v1")
    .addCookieAuth("kh_session")
    .addBearerAuth({ type: "http", scheme: "bearer", bearerFormat: "opaque" }, "deviceBearer")
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup("api/docs", app, document, {
    customSiteTitle: "Knowledge Hub API",
    swaggerOptions: { persistAuthorization: true },
  });

  await app.listen(env.port, "0.0.0.0");
  // eslint-disable-next-line no-console
  console.log(`[kh-api] listening on :${env.port} (${env.nodeEnv})`);
}

void bootstrap();
