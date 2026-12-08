import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { decryptKey } from "../admin/crypto";
import { GateError } from "./gate-error";
import { providerIsCloud } from "./cloud";

export interface ResolvedRoute {
  providerId: string;
  providerName: string;
  baseUrl: string;
  /** 已确认的 OpenAI 兼容根（含 /v1）；未确认时回落到 baseUrl。 */
  apiBaseUrl: string;
  kind: string;
  model: string;
  params: Record<string, unknown>;
  /** 云端 Provider 需按空间审批后才能调用（设计 BR-05）。 */
  cloud: boolean;
  apiKey?: string;
}

/**
 * 设计 5.9：space → env → global 三级回退；embedding 例外，只读 global。
 * 每次调用都查库（逐任务解析），不做跨请求/跨尝试缓存。
 */
@Injectable()
export class ModelGatewayService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(
    scopeType: "space" | "env" | "global",
    scopeId: string,
    purpose: "chat" | "assist" | "embedding" | "rerank" | "organize" | "knowledge_extract",
    opts?: { spaceIds?: string[] },
  ): Promise<ResolvedRoute> {
    const chain: [string, string][] =
      purpose === "embedding"
        ? [["global", ""]]
        : [
            [scopeType, scopeId],
            ["env", env.nodeEnv],
            ["global", ""],
          ];

    for (const [st, sid] of chain) {
      const route = await this.prisma.modelRoute.findUnique({
        where: { scopeType_scopeId_purpose: { scopeType: st, scopeId: sid, purpose } },
        include: { provider: true },
      });
      if (!route) continue;
      const p = route.provider;
      if (!p.enabled) {
        throw new GateError("MODEL_PROVIDER_DISABLED", `Provider 已停用：${p.name}`);
      }
      const expectedKind = purpose === "embedding" ? "embedding" : purpose === "rerank" ? "rerank" : "chat";
      if (p.kind !== expectedKind) {
        throw new GateError("MODEL_ROUTE_UNSET", `${purpose} 路由指向非 ${expectedKind} Provider：${p.name}`);
      }
      const snap = p.discovered as { canonicalBaseUrl?: unknown } | null;
      const canonical = typeof snap?.canonicalBaseUrl === "string" ? snap.canonicalBaseUrl : "";
      const cloud = providerIsCloud(p);
      if (cloud && ["chat", "assist", "organize", "knowledge_extract", "rerank"].includes(purpose)) {
        const spaces = (opts?.spaceIds?.length ? opts.spaceIds : scopeType === "space" ? [scopeId] : []).filter(Boolean);
        await this.assertCloudApproved(p.id, p.name, route.model, purpose, spaces);
      }
      return {
        providerId: p.id,
        providerName: p.name,
        baseUrl: p.baseUrl,
        apiBaseUrl: canonical || p.baseUrl,
        kind: p.kind,
        model: route.model,
        params: (route.params ?? {}) as Record<string, unknown>,
        cloud,
        ...(p.apiKeyEnc ? { apiKey: decryptKey(p.apiKeyEnc) } : {}),
      };
    }
    throw new GateError("MODEL_ROUTE_UNSET", `未配置 ${purpose} 模型路由（scope=${scopeType}）`);
  }

  /** 云端调用前逐次校验：空间 + 用途 + Provider + 模型 + 未过期（备用切换同样走这里）。 */
  private async assertCloudApproved(
    providerId: string,
    providerName: string,
    model: string,
    purpose: string,
    spaceIds: string[],
  ): Promise<void> {
    if (spaceIds.length === 0) {
      throw new GateError("CLOUD_MODEL_UNAPPROVED", `云端模型「${providerName}」须在空间内使用，且先完成审批`);
    }
    const rows = await this.prisma.approval.findMany({
      where: { type: "cloud_model", status: "approved", targetType: "space", targetId: { in: spaceIds } },
      select: { targetId: true, payload: true, expiresAt: true },
    });
    const now = Date.now();
    const approvedSpaces = new Set(
      rows.filter((r) => {
        const pl = (r.payload ?? {}) as { providerId?: unknown; model?: unknown; purposes?: unknown };
        const purposes = Array.isArray(pl.purposes) ? pl.purposes : [];
        return (
          pl.providerId === providerId &&
          pl.model === model &&
          purposes.includes(purpose) &&
          (!r.expiresAt || r.expiresAt.getTime() > now)
        );
      }).map((r) => r.targetId),
    );
    const ok = spaceIds.every((spaceId) => approvedSpaces.has(spaceId));
    if (!ok) {
      throw new GateError(
        "CLOUD_MODEL_UNAPPROVED",
        `云端模型「${providerName}/${model}」未获审批或已过期（需空间 + 用途 + Provider + 模型绑定）`,
      );
    }
  }
}