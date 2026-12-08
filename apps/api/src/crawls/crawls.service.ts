import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { env } from "../config/env";
import { JobsService } from "../jobs/jobs.service";
import { AclService } from "../pages/acl.service";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import { resolveSpaceRole } from "../spaces/space-role";
import type { AuthUser } from "../common/auth-context";
import { CrawlTerminalError, resolveTarget } from "./crawl-url";
import { bumpPages, onePageId, tombstonePages } from "../common/sync-seq";

export type CrawlItem = { url: string; pageId: string; jobId: string; reused: boolean };
export type CrawlRejection = { url: string; code: string; message: string };

function initialTitle(url: URL): string {
  let path = url.pathname;
  try {
    path = decodeURI(path);
  } catch {
    /* 保留原样 */
  }
  const tail = path === "/" || !path ? "" : path.replace(/\/$/, "");
  return `${url.host}${tail}`.slice(0, 200);
}

/**
 * F-10 提交侧：白名单（空=拒绝）+ SSRF 预检 + 按用户限频；通过后立即建 webclip 页并入队。
 * 抓取本身在 Worker 里做（网络失败走既有 5s/30s/120s 重试），提交端点只做不会变好的校验。
 */
@Injectable()
export class CrawlsService {
  private readonly log = new Logger(CrawlsService.name);
  /** 单实例内存滑窗即可：限频是防误触/刷接口，不是计费口径。 */
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly settings: SettingsService,
    private readonly acl: AclService,
  ) {}

  private consumeRate(userId: string, count: number): void {
    const now = Date.now();
    const windowMs = env.crawl.rateWindowMs;
    const recent = (this.hits.get(userId) ?? []).filter((t) => now - t < windowMs);
    if (recent.length + count > env.crawl.rateMaxUrls) {
      throw new HttpException(
        {
          code: "CRAWL_RATE_LIMITED",
          message: `抓取过于频繁：${Math.round(windowMs / 60_000)} 分钟内最多 ${env.crawl.rateMaxUrls} 个链接`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(...new Array<number>(count).fill(now));
    this.hits.set(userId, recent);
  }

  async submit(
    user: AuthUser,
    dto: { spaceId: string; parentId?: string; urls: string[] },
  ): Promise<{ items: CrawlItem[]; rejected: CrawlRejection[] }> {
    const role = await resolveSpaceRole(this.prisma, user, dto.spaceId);
    if (!role || role === "viewer") throw new ForbiddenException("需要空间编辑权限");

    if (dto.parentId) {
      const parent = await this.prisma.page.findUnique({ where: { id: dto.parentId } });
      if (!parent || parent.deletedAt || parent.spaceId !== dto.spaceId) {
        throw new NotFoundException("父页面不存在");
      }
      await this.acl.assertCan(user, dto.parentId, "editor");
    }

    const whitelist = await this.settings.crawlWhitelist();
    if (!whitelist.length) {
      throw new BadRequestException("抓取白名单为空，请先在「系统参数」中添加允许抓取的域名");
    }

    const urls = dto.urls.map((u) => u.trim()).filter(Boolean);
    if (!urls.length) throw new BadRequestException("至少提供一个链接");
    if (urls.length > env.crawl.maxUrlsPerRequest) {
      throw new BadRequestException(`单次最多提交 ${env.crawl.maxUrlsPerRequest} 个链接`);
    }
    this.consumeRate(user.id, urls.length);

    const items: CrawlItem[] = [];
    const rejected: CrawlRejection[] = [];

    for (const raw of urls) {
      let target;
      try {
        target = await resolveTarget(raw, whitelist, env.crawl.allowPrivate);
      } catch (err) {
        rejected.push({
          url: raw,
          code: err instanceof CrawlTerminalError ? err.code : "CRAWL_BAD_URL",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const pageId = uuidv7();
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.page.create({
            data: {
              id: pageId,
              spaceId: dto.spaceId,
              parentId: dto.parentId ?? null,
              type: "webclip",
              title: initialTitle(target.url),
              status: "draft",
              content: {
                schema: "webclip-v1",
                url: target.url.toString(),
                status: "fetching",
                fetchedAt: null,
                markdown: "",
              },
              createdBy: user.id,
              updatedBy: user.id,
            },
          });
          await bumpPages(tx, dto.spaceId, onePageId(pageId));
        });
        const { jobId, reused } = await this.jobs.enqueuePage(pageId, "crawl");
        items.push({ url: raw, pageId, jobId, reused });
      } catch (err) {
        // 建页成功而入队失败会留下永远 fetching 的空页：直接回滚这一条（已 bump 过 seq，故留墓碑）。
        await this.prisma
          .$transaction(async (tx) => {
            await tombstonePages(tx, dto.spaceId, onePageId(pageId));
            await tx.$executeRaw`DELETE FROM pages WHERE id = ${pageId}::uuid`;
          })
          .catch(() => undefined);
        rejected.push({
          url: raw,
          code: err instanceof CrawlTerminalError ? err.code : "CRAWL_ENQUEUE_FAILED",
          message: err instanceof Error ? err.message : String(err),
        });
        this.log.warn(`剪藏提交失败 url=${raw}: ${String(err)}`);
      }
    }

    return { items, rejected };
  }
}