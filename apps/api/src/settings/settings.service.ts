import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isHostWhitelisted, normalizeHostEntry } from "../crawls/crawl-url";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthUser } from "../common/auth-context";
import {
  CRAWL_WHITELIST_LIMIT,
  REGISTRATION_VALUES,
  RETENTION_DAYS_LIMIT,
  SETTING_DEFAULTS,
  SETTING_KEYS,
  UPLOAD_MAX_MB_LIMIT,
  type RegistrationValue,
} from "./settings.constants";

export interface SettingsView {
  registration: RegistrationValue;
  upload: { maxMb: number };
  crawl: { whitelist: string[] };
  public: { requireApproval: boolean };
  retention: { days: number };
  graph: { crossSpace: boolean };
  push: { enabled: boolean };
  updatedAt: Record<string, string | null>;
}

export interface SettingsChange {
  key: string;
  from: unknown;
  to: unknown;
}

export interface PatchSettingsInput {
  registration?: RegistrationValue;
  upload?: { maxMb: number };
  crawl?: { whitelist: string[] };
  public?: { requireApproval: boolean };
  retention?: { days: number };
  graph?: { crossSpace: boolean };
  push?: { enabled: boolean };
}

const ALL_KEYS = Object.values(SETTING_KEYS) as string[];

@Injectable()
export class SettingsService {
  private readonly log = new Logger(SettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 每类取值都做钳制：坏数据（手工改库/旧版本）不得让上传或清理行为失控。 */
  async get(): Promise<SettingsView> {
    const rows = await this.prisma.systemSetting.findMany({
      where: { key: { in: ALL_KEYS } },
      select: { key: true, value: true, updatedAt: true },
    });
    const value = new Map(rows.map((r) => [r.key, r.value]));
    const updatedAt = Object.fromEntries(
      rows.map((r) => [r.key, r.updatedAt.toISOString()] as const),
    );

    return {
      registration: pickRegistration(value.get(SETTING_KEYS.registration)),
      upload: { maxMb: clampInt(value.get(SETTING_KEYS.uploadMaxMb), SETTING_DEFAULTS.uploadMaxMb, 1, UPLOAD_MAX_MB_LIMIT) },
      crawl: { whitelist: pickWhitelist(value.get(SETTING_KEYS.crawlWhitelist)) },
      public: {
        requireApproval:
          typeof value.get(SETTING_KEYS.publicRequireApproval) === "boolean"
            ? (value.get(SETTING_KEYS.publicRequireApproval) as boolean)
            : SETTING_DEFAULTS.publicRequireApproval,
      },
      retention: {
        days: clampInt(
          value.get(SETTING_KEYS.retentionDays),
          SETTING_DEFAULTS.retentionDays,
          1,
          RETENTION_DAYS_LIMIT,
        ),
      },
      graph: {
        crossSpace:
          typeof value.get(SETTING_KEYS.graphCrossSpace) === "boolean"
            ? (value.get(SETTING_KEYS.graphCrossSpace) as boolean)
            : SETTING_DEFAULTS.graphCrossSpace,
      },
      push: {
        enabled:
          typeof value.get(SETTING_KEYS.pushEnabled) === "boolean"
            ? (value.get(SETTING_KEYS.pushEnabled) as boolean)
            : SETTING_DEFAULTS.pushEnabled,
      },
      updatedAt,
    };
  }

  /** 上传校验直接读库：保存即生效，不做进程内缓存，避免多实例不一致。 */
  async uploadLimit(): Promise<{ maxMb: number; maxBytes: number }> {
    const row = await this.prisma.systemSetting.findUnique({
      where: { key: SETTING_KEYS.uploadMaxMb },
      select: { value: true },
    });
    const maxMb = clampInt(row?.value, SETTING_DEFAULTS.uploadMaxMb, 1, UPLOAD_MAX_MB_LIMIT);
    return { maxMb, maxBytes: maxMb * 1024 * 1024 };
  }

  /** 抓取白名单同样现读：改完设置即对下一次提交/抓取生效（空数组=拒绝一切）。 */
  async crawlWhitelist(): Promise<string[]> {
    const row = await this.prisma.systemSetting.findUnique({
      where: { key: SETTING_KEYS.crawlWhitelist },
      select: { value: true },
    });
    return pickWhitelist(row?.value);
  }

  async appendCrawlWhitelist(user: AuthUser, hosts: string[]): Promise<SettingsView & { changes: SettingsChange[] }> {
    const additions = [...new Set(hosts.map(normalizeHostEntry).filter(Boolean))];
    if (!additions.length) throw new BadRequestException("至少提供一个有效域名");

    let changes: SettingsChange[] = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (${SETTING_KEYS.crawlWhitelist}, '[]'::jsonb, now())
        ON CONFLICT (key) DO NOTHING
      `;
      await tx.$queryRaw`
        SELECT key FROM system_settings
        WHERE key = ${SETTING_KEYS.crawlWhitelist}
        FOR UPDATE
      `;
      const row = await tx.systemSetting.findUnique({
        where: { key: SETTING_KEYS.crawlWhitelist },
        select: { value: true },
      });
      const current = pickWhitelist(row?.value);
      const missing = additions.filter((host) => !isHostWhitelisted(host, current));
      if (current.length + missing.length > CRAWL_WHITELIST_LIMIT) {
        throw new BadRequestException(`抓取白名单最多 ${CRAWL_WHITELIST_LIMIT} 个域名，请先清理后再添加`);
      }
      if (!missing.length) return;
      const merged = [...current, ...missing];
      await tx.systemSetting.update({
        where: { key: SETTING_KEYS.crawlWhitelist },
        data: { value: merged, updatedBy: user.id, updatedAt: new Date() },
      });
      changes = [{ key: SETTING_KEYS.crawlWhitelist, from: current, to: merged }];
    });

    this.log.log(
      JSON.stringify({
        event: "settings.crawl_whitelist.append",
        actor: user.id,
        changes: changes.map((change) => change.key),
      }),
    );
    return { ...(await this.get()), changes };
  }

  /** 只写变更键；返回变更摘要供前端展示与日志审计。 */
  async patch(user: AuthUser, input: PatchSettingsInput): Promise<SettingsView & { changes: SettingsChange[] }> {
    const current = await this.get();
    const changes: SettingsChange[] = [];
    const writes: { key: string; to: Prisma.InputJsonValue }[] = [];

    if (input.registration !== undefined && input.registration !== current.registration) {
      changes.push({ key: SETTING_KEYS.registration, from: current.registration, to: input.registration });
      writes.push({ key: SETTING_KEYS.registration, to: input.registration });
    }
    if (input.upload && input.upload.maxMb !== current.upload.maxMb) {
      changes.push({ key: SETTING_KEYS.uploadMaxMb, from: current.upload.maxMb, to: input.upload.maxMb });
      writes.push({ key: SETTING_KEYS.uploadMaxMb, to: input.upload.maxMb });
    }
    if (input.crawl && !sameList(input.crawl.whitelist, current.crawl.whitelist)) {
      changes.push({ key: SETTING_KEYS.crawlWhitelist, from: current.crawl.whitelist, to: input.crawl.whitelist });
      writes.push({ key: SETTING_KEYS.crawlWhitelist, to: input.crawl.whitelist });
    }
    if (input.public && input.public.requireApproval !== current.public.requireApproval) {
      changes.push({
        key: SETTING_KEYS.publicRequireApproval,
        from: current.public.requireApproval,
        to: input.public.requireApproval,
      });
      writes.push({ key: SETTING_KEYS.publicRequireApproval, to: input.public.requireApproval });
    }
    if (input.retention && input.retention.days !== current.retention.days) {
      changes.push({ key: SETTING_KEYS.retentionDays, from: current.retention.days, to: input.retention.days });
      writes.push({ key: SETTING_KEYS.retentionDays, to: input.retention.days });
    }
    if (input.graph && input.graph.crossSpace !== current.graph.crossSpace) {
      changes.push({ key: SETTING_KEYS.graphCrossSpace, from: current.graph.crossSpace, to: input.graph.crossSpace });
      writes.push({ key: SETTING_KEYS.graphCrossSpace, to: input.graph.crossSpace });
    }
    if (input.push && input.push.enabled !== current.push.enabled) {
      changes.push({ key: SETTING_KEYS.pushEnabled, from: current.push.enabled, to: input.push.enabled });
      writes.push({ key: SETTING_KEYS.pushEnabled, to: input.push.enabled });
    }

    if (writes.length) {
      await this.prisma.$transaction(
        writes.map((w) =>
          this.prisma.systemSetting.upsert({
            where: { key: w.key },
            update: { value: w.to, updatedBy: user.id, updatedAt: new Date() },
            create: { key: w.key, value: w.to, updatedBy: user.id },
          }),
        ),
      );
    }

    this.log.log(
      JSON.stringify({
        event: "settings.update",
        actor: user.id,
        changes: changes.map((c) => c.key),
      }),
    );

    return { ...(await this.get()), changes };
  }
}

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function pickRegistration(raw: unknown): RegistrationValue {
  return (REGISTRATION_VALUES as readonly unknown[]).includes(raw)
    ? (raw as RegistrationValue)
    : SETTING_DEFAULTS.registration;
}

function pickWhitelist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...SETTING_DEFAULTS.crawlWhitelist];
  return raw.filter((v): v is string => typeof v === "string").slice(0, CRAWL_WHITELIST_LIMIT);
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}