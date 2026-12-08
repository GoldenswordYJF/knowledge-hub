import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Put,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { RequireSysadmin } from "../common/guards/roles.guard";
import { PutRouteDto } from "./providers.dto";

const KIND_BY_PURPOSE: Record<string, string> = {
  chat: "chat",
  assist: "chat",
  organize: "chat",
  knowledge_extract: "chat",
  embedding: "embedding",
  rerank: "rerank",
};

@Controller("admin/routes")
@RequireSysadmin()
export class RoutesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list() {
    const rows = await this.prisma.modelRoute.findMany({
      orderBy: [{ scopeType: "asc" }, { purpose: "asc" }],
      include: {
        provider: { select: { id: true, name: true, kind: true, enabled: true, baseUrl: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      scopeType: r.scopeType,
      scopeId: r.scopeId,
      purpose: r.purpose,
      providerId: r.providerId,
      model: r.model,
      params: r.params,
      updatedAt: r.updatedAt,
      provider: r.provider,
    }));
  }

  @Put()
  async put(@Body() dto: PutRouteDto) {
    const scope = dto.scopeType ?? "global";
    if (scope !== "global") {
      if (dto.purpose === "embedding") {
        throw new BadRequestException({
          code: "EMBEDDING_ROUTE_GLOBAL_ONLY",
          message: "M1 嵌入路由仅支持 global",
        });
      }
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "M1 仅支持 global 路由写入",
      });
    }
    if (dto.scopeId) {
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "global 路由的 scopeId 必须为空",
      });
    }

    const provider = await this.prisma.modelProvider.findUnique({ where: { id: dto.providerId } });
    if (!provider) throw new NotFoundException("Provider 不存在");
    const expectedKind = KIND_BY_PURPOSE[dto.purpose];
    if (expectedKind && provider.kind !== expectedKind) {
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: `purpose=${dto.purpose} 需要 kind=${expectedKind} 的 Provider`,
        details: { providerKind: provider.kind },
      });
    }

    const route = await this.prisma.modelRoute.upsert({
      where: {
        scopeType_scopeId_purpose: {
          scopeType: "global",
          scopeId: "",
          purpose: dto.purpose,
        },
      },
      update: {
        providerId: dto.providerId,
        model: dto.model,
        ...(dto.params !== undefined ? { params: dto.params as Prisma.InputJsonValue } : {}),
      },
      create: {
        id: uuidv7(),
        scopeType: "global",
        scopeId: "",
        purpose: dto.purpose,
        providerId: dto.providerId,
        model: dto.model,
        params: (dto.params ?? {}) as Prisma.InputJsonValue,
      },
    });
    return route;
  }

  @Delete(":id")
  async remove(@Param("id") id: string) {
    const route = await this.prisma.modelRoute.findUnique({ where: { id } });
    if (!route) throw new NotFoundException("路由不存在");
    await this.prisma.modelRoute.delete({ where: { id } });
    return { ok: true, id, purpose: route.purpose };
  }
}