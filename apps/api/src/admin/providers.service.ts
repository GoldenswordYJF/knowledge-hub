import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { encryptKey, decryptKey } from "./crypto";
import { providerIsCloud } from "../model/cloud";
import {
  DiscoveryError,
  candidateCanonical,
  normalizeBaseUrl,
  probeEmbeddings,
  probeModels,
  type DiscoveryResult,
} from "./provider-discovery";
import type { CreateProviderDto, DiscoverDto, UpdateProviderDto } from "./providers.dto";

type Snapshot = {
  models?: string[];
  canonicalBaseUrl?: string;
  canonicalConfirmed?: boolean;
  fetchedAt?: string | null;
  lastProbeError?: string;
  overrides?: Record<string, unknown>;
  /** 显式云端标记；缺省按 baseUrl 主机推断（见 model/cloud.ts）。 */
  cloud?: boolean;
};

const EMPTY_SNAPSHOT: Snapshot = {};

function fail(code: string, message: string, details?: unknown): never {
  throw new BadRequestException({ code, message, ...(details === undefined ? {} : { details }) });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asStringArray(v: Prisma.JsonValue): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function snapshotOf(v: Prisma.JsonValue): Snapshot {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Snapshot) : EMPTY_SNAPSHOT;
}

function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function assertSubset(requested: string[], allowed: string[], reason: string): void {
  const bad = requested.filter((id) => !allowed.includes(id));
  if (bad.length > 0) fail("VALIDATION_ERROR", `${reason} 不在模型目录中`, { reason, models: bad });
}

/** 旧 overrides 过滤 → 应用请求键（null 删键）。allowed=null 表示不校验键。 */
function applyOverrides(
  base: Record<string, unknown>,
  patch: Record<string, unknown> | undefined,
  allowed: string[] | null,
): Record<string, unknown> {
  const out = { ...base };
  if (!patch) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (allowed !== null && !allowed.includes(key)) {
      fail("VALIDATION_ERROR", `overrides 键 ${key} 不在模型目录中`, {
        reason: "OVERRIDES_KEY_NOT_IN_SNAPSHOT",
        models: [key],
      });
    }
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return out;
}

function filterOverrides(
  overrides: Record<string, unknown> | undefined,
  allowed: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([key]) => allowed.includes(key)),
  );
}

@Injectable()
export class ProvidersService {
  private readonly log = new Logger(ProvidersService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const rows = await this.prisma.modelProvider.findMany({ orderBy: { createdAt: "asc" } });
    return rows.map((p) => this.view(p));
  }

  async discover(dto: DiscoverDto, actor: string, requestId?: string) {
    let result: DiscoveryResult;
    try {
      result = await probeModels(dto.baseUrl, dto.apiKey);
    } catch (err) {
      if (err instanceof DiscoveryError) {
        fail("VALIDATION_ERROR", err.message, { reason: "DISCOVERY_UNAVAILABLE" });
      }
      throw err;
    }
    this.audit("provider.discover", actor, undefined, result.canonicalBaseUrl, result.models.length, result.warnings, requestId);
    return {
      models: result.models.map((m) => ({
        id: m.id,
        contextWindow: m.contextWindow,
        modalities: m.modalities,
        meta: m.meta,
      })),
      source: "openai-compatible" as const,
      canonicalBaseUrl: result.canonicalBaseUrl,
      warnings: result.warnings,
    };
  }

  async create(dto: CreateProviderDto, actor: string, requestId?: string) {
    let base: string;
    try {
      base = normalizeBaseUrl(dto.baseUrl);
    } catch (err) {
      fail("VALIDATION_ERROR", errText(err), { reason: "INVALID_BASE_URL" });
    }

    const requestModels = dto.models ?? [];
    const warnings: string[] = [];
    let probe: DiscoveryResult | null = null;
    let lastProbeError: string | undefined;
    try {
      probe = await probeModels(base, dto.apiKey, true);
    } catch (err) {
      warnings.push("discovery_unavailable");
      lastProbeError = errText(err);
    }

    let discovered: Snapshot;
    let providerModels = requestModels;
    if (probe) {
      const ids = probe.models.map((m) => m.id);
      assertSubset(requestModels, ids, "models");
      discovered = {
        models: ids,
        canonicalBaseUrl: probe.canonicalBaseUrl,
        canonicalConfirmed: true,
        fetchedAt: new Date().toISOString(),
        overrides: applyOverrides({}, dto.overrides, ids),
      };
      warnings.push(...probe.warnings);
    } else {
      discovered = {
        models: requestModels,
        canonicalBaseUrl: candidateCanonical(base),
        canonicalConfirmed: false,
        fetchedAt: null,
        lastProbeError,
        overrides: applyOverrides({}, dto.overrides, requestModels),
      };
    }

    if (dto.cloud !== undefined) discovered.cloud = dto.cloud;

    if (dto.kind === "embedding") {
      if (probe) {
        const model = await this.resolveEmbedModel(dto.embedModel, providerModels, discovered.models ?? []);
        if (!model) warnings.push("embeddings_probe_skipped");
        else await this.probeEmbed(probe.canonicalBaseUrl, model, dto.apiKey);
      } else {
        warnings.push("embeddings_probe_skipped");
      }
    }

    let created;
    try {
      created = await this.prisma.modelProvider.create({
        data: {
          id: uuidv7(),
          name: dto.name,
          kind: dto.kind,
          baseUrl: base,
          apiKeyEnc: dto.apiKey ? encryptKey(dto.apiKey) : null,
          models: providerModels,
          discovered: discovered as Prisma.InputJsonValue,
          enabled: dto.enabled ?? true,
        },
      });
    } catch (err) {
      this.duplicateName(err);
      throw err;
    }
    this.audit("provider.save", actor, created.id, base, providerModels.length, warnings, requestId);
    return { provider: this.view(created), warnings };
  }

  async update(id: string, dto: UpdateProviderDto, actor: string, requestId?: string) {
    const old = await this.prisma.modelProvider.findUnique({ where: { id } });
    if (!old) throw new NotFoundException("Provider 不存在");

    let newBase = old.baseUrl;
    if (dto.baseUrl !== undefined) {
      try {
        newBase = normalizeBaseUrl(dto.baseUrl);
      } catch (err) {
        fail("VALIDATION_ERROR", errText(err), { reason: "INVALID_BASE_URL" });
      }
    }
    const oldSnap = snapshotOf(old.discovered);
    const oldModels = asStringArray(old.models);
    const baseChanged = newBase !== old.baseUrl;
    const fieldsChanged =
      dto.apiKey !== undefined ||
      (dto.kind !== undefined && dto.kind !== old.kind) ||
      (dto.models !== undefined && !sameArray(dto.models, oldModels)) ||
      dto.embedModel !== undefined;
    const needProbe = baseChanged || fieldsChanged || !oldSnap.canonicalBaseUrl;
    const kind = dto.kind ?? old.kind;
    const providerModels = dto.models ?? oldModels;

    const warnings: string[] = [];
    let probe: DiscoveryResult | null = null;
    let lastProbeError: string | undefined;
    let apiKey: string | undefined;
    if (needProbe) {
      apiKey = dto.apiKey ?? this.storedKey(old.apiKeyEnc);
      try {
        probe = await probeModels(newBase, apiKey, true);
      } catch (err) {
        lastProbeError = errText(err);
      }
      if (!probe) warnings.push("discovery_unavailable");
    }

    let discovered: Snapshot;
    if (!needProbe) {
      // 只改 name/enabled/overrides：请求键须 ⊆ 旧快照。
      discovered = {
        ...oldSnap,
        overrides: applyOverrides(
          oldSnap.overrides ?? {},
          dto.overrides,
          oldSnap.models ?? [],
        ),
      };
    } else if (probe) {
      const ids = probe.models.map((m) => m.id);
      assertSubset(providerModels, ids, "models");
      discovered = {
        models: ids,
        canonicalBaseUrl: probe.canonicalBaseUrl,
        canonicalConfirmed: true,
        fetchedAt: new Date().toISOString(),
        overrides: applyOverrides(filterOverrides(oldSnap.overrides, ids), dto.overrides, ids),
      };
      warnings.push(...probe.warnings);
    } else if (baseChanged || !oldSnap.canonicalBaseUrl) {
      // baseUrl 变更或旧快照无 canonical：旧快照作废，写候选根。
      discovered = {
        models: providerModels,
        canonicalBaseUrl: candidateCanonical(newBase),
        canonicalConfirmed: false,
        fetchedAt: null,
        lastProbeError,
        overrides: applyOverrides({}, dto.overrides, providerModels),
      };
    } else {
      // 其余失败：保留旧快照，只记录错误并合入 overrides。
      discovered = {
        ...oldSnap,
        lastProbeError,
        overrides: applyOverrides(
          oldSnap.overrides ?? {},
          dto.overrides,
          dto.models ?? oldSnap.models ?? [],
        ),
      };
    }

    if (dto.cloud !== undefined) discovered.cloud = dto.cloud;
    else if (oldSnap.cloud !== undefined) discovered.cloud = oldSnap.cloud;

    if (probe && kind === "embedding") {
      const model = await this.resolveEmbedModel(
        dto.embedModel,
        providerModels,
        discovered.models ?? [],
      );
      if (!model) warnings.push("embeddings_probe_skipped");
      else await this.probeEmbed(probe.canonicalBaseUrl, model, apiKey);
    }

    let updated;
    try {
      updated = await this.prisma.modelProvider.update({
        where: { id },
        data: {
          baseUrl: newBase,
          models: providerModels,
          discovered: discovered as Prisma.InputJsonValue,
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.kind !== undefined ? { kind: dto.kind } : {}),
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
          ...(dto.apiKey !== undefined ? { apiKeyEnc: encryptKey(dto.apiKey) } : {}),
        },
      });
    } catch (err) {
      this.duplicateName(err);
      throw err;
    }
    this.audit("provider.save", actor, id, newBase, providerModels.length, warnings, requestId);
    return { provider: this.view(updated), warnings };
  }

  /** 仍被路由引用的 Provider 拒绝删除：删掉它会连带让对话/检索失配，必须先显式删路由。 */
  async remove(id: string, actor: string, requestId?: string) {
    const p = await this.prisma.modelProvider.findUnique({
      where: { id },
      select: { id: true, name: true, baseUrl: true, _count: { select: { routes: true } } },
    });
    if (!p) throw new NotFoundException("Provider 不存在");
    if (p._count.routes > 0) {
      throw new ConflictException(
        `Provider「${p.name}」仍被 ${p._count.routes} 条模型路由引用，请先在「模型路由」中删除`,
      );
    }
    try {
      await this.prisma.modelProvider.delete({ where: { id } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
        throw new ConflictException(`Provider「${p.name}」仍被模型路由引用，请先在「模型路由」中删除`);
      }
      throw err;
    }
    this.audit("provider.delete", actor, id, p.baseUrl, 0, [], requestId);
    return { ok: true, id, name: p.name };
  }

  async test(id: string, refresh: boolean, actor: string, requestId?: string) {
    const p = await this.prisma.modelProvider.findUnique({ where: { id } });
    if (!p) throw new NotFoundException("Provider 不存在");
    const apiKey = this.storedKey(p.apiKeyEnc);
    try {
      const result = await probeModels(p.baseUrl, apiKey, refresh);
      if (refresh) {
        const ids = result.models.map((m) => m.id);
        const oldSnap = snapshotOf(p.discovered);
        await this.prisma.modelProvider.update({
          where: { id },
          data: {
            discovered: {
              models: ids,
              canonicalBaseUrl: result.canonicalBaseUrl,
              canonicalConfirmed: true,
              fetchedAt: new Date().toISOString(),
              overrides: filterOverrides(oldSnap.overrides, ids),
            } as Prisma.InputJsonValue,
          },
        });
      }
      this.audit("provider.test", actor, id, result.canonicalBaseUrl, result.models.length, result.warnings, requestId);
      return {
        ok: true,
        canonicalBaseUrl: result.canonicalBaseUrl,
        models: result.models.length,
        warnings: result.warnings,
        refreshed: refresh,
      };
    } catch (err) {
      this.audit("provider.test", actor, id, p.baseUrl, 0, ["connection_failed"], requestId);
      return { ok: false, error: errText(err), refreshed: false };
    }
  }

  private view(p: {
    id: string;
    name: string;
    kind: string;
    baseUrl: string;
    models: Prisma.JsonValue;
    discovered: Prisma.JsonValue;
    enabled: boolean;
    createdAt: Date;
  }) {
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      baseUrl: p.baseUrl,
      models: asStringArray(p.models),
      discovered: snapshotOf(p.discovered),
      enabled: p.enabled,
      cloud: providerIsCloud({ baseUrl: p.baseUrl, discovered: p.discovered }),
      createdAt: p.createdAt,
    };
  }

  private storedKey(enc: string | null): string | undefined {
    if (!enc) return undefined;
    try {
      return decryptKey(enc);
    } catch {
      fail("VALIDATION_ERROR", "已存 API Key 无法解密，请重新提供", { reason: "API_KEY_UNREADABLE" });
    }
  }

  private async resolveEmbedModel(
    explicit: string | undefined,
    providerModels: string[],
    snapshotModels: string[],
  ): Promise<string | null> {
    if (explicit) return explicit;
    const route = await this.prisma.modelRoute.findUnique({
      where: {
        scopeType_scopeId_purpose: { scopeType: "global", scopeId: "", purpose: "embedding" },
      },
    });
    if (route && providerModels.includes(route.model)) return route.model;
    return snapshotModels[0] ?? null;
  }

  private async probeEmbed(canonicalBaseUrl: string, model: string, apiKey?: string): Promise<void> {
    try {
      await probeEmbeddings(canonicalBaseUrl, model, apiKey);
    } catch (err) {
      fail("VALIDATION_ERROR", errText(err), { reason: "EMBEDDINGS_NOT_REACHABLE", model });
    }
  }

  private duplicateName(err: unknown): void {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      fail("DUPLICATE_PROVIDER_NAME", "Provider 名称已存在");
    }
  }

  private audit(
    event: string,
    actor: string,
    providerId: string | undefined,
    baseUrl: string,
    resultCount: number,
    warnings: string[],
    requestId?: string,
  ): void {
    let host = "";
    try {
      host = new URL(baseUrl).host;
    } catch {
      host = "(invalid)";
    }
    this.log.log(
      `${event} actor=${actor}${providerId ? ` providerId=${providerId}` : ""} host=${host} ` +
        `resultCount=${resultCount} warnings=${warnings.join("|") || "-"} requestId=${requestId ?? "-"}`,
    );
  }
}