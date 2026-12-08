import { uuidv7 } from "@kh/shared";
import { env } from "../config/env";
import { PagesService } from "../pages/pages.service";
import { PrismaService } from "../prisma/prisma.service";
import { SettingsService } from "../settings/settings.service";
import type { StoragePort } from "../storage/storage.port";
import { extractArticle } from "./crawl-extract";
import { fetchPage } from "./crawl-fetch";
import { localizeImages, sanitizeClipHtml } from "./crawl-html";
import { CrawlTerminalError } from "./crawl-url";

export type CrawlOutcome =
  | { action: "index"; note?: string }
  | { action: "empty"; message: string; code: string };

export interface CrawlDeps {
  prisma: PrismaService;
  storage: StoragePort;
  pages: PagesService;
  settings: SettingsService;
}

type WebclipContent = {
  schema?: string;
  url?: string;
  status?: string;
  markdown?: string;
  html?: string;
};

function snapshotKey(sha256: string): string {
  return `snapshots/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}.html`;
}

/**
 * 抓取 → 清洗 → 快照入库 → CAS 写回。已写回但索引失败的重试不再重复抓网页，
 * 直接走索引（content.status 已是 ready 且正文非空）。
 */
export async function runCrawl(
  deps: CrawlDeps,
  pageId: string,
  revision: number,
  content: WebclipContent,
): Promise<CrawlOutcome> {
  if (!content.url) throw new CrawlTerminalError("CRAWL_BAD_URL", "剪藏页缺少来源链接");
  if (content.status === "ready" && content.markdown && content.html) {
    return { action: "index", note: "正文已抓取，继续索引" };
  }

  const whitelist = await deps.settings.crawlWhitelist();
  if (!whitelist.length) {
    throw new CrawlTerminalError("CRAWL_HOST_NOT_ALLOWED", "抓取白名单已清空，放弃本次抓取");
  }

  const fetched = await fetchPage(content.url, {
    whitelist,
    allowPrivate: env.crawl.allowPrivate,
    timeoutMs: env.crawl.timeoutMs,
    maxRedirects: env.crawl.maxRedirects,
    maxBytes: env.crawl.maxBytes,
  });
  const article = extractArticle(fetched.html, fetched.finalUrl);
  if (!article) {
    throw new CrawlTerminalError("CRAWL_EMPTY", "页面没有可提取的正文");
  }

  const localized = await localizeImages(article.html, article.images, {
    prisma: deps.prisma,
    storage: deps.storage,
    pageId,
    referer: fetched.finalUrl,
    allowPrivate: env.crawl.allowPrivate,
  });
  const articleHtml = sanitizeClipHtml(localized.html);

  const key = snapshotKey(fetched.sha256);
  let object = await deps.prisma.object.findUnique({ where: { sha256: fetched.sha256 } });
  if (!object) {
    // 先落盘再登记，避免出现有行无字节的快照。
    await deps.storage.put(key, fetched.raw);
    object = await deps.prisma.object.upsert({
      where: { sha256: fetched.sha256 },
      create: {
        id: uuidv7(),
        sha256: fetched.sha256,
        mime: "text/html",
        size: BigInt(fetched.raw.length),
        storageKey: key,
        kind: "snapshot",
        createdBy: null,
      },
      update: {},
    });
  }
  await deps.prisma.pageObject.upsert({
    where: { pageId_objectId_role: { pageId, objectId: object.id, role: "snapshot" } },
    create: { pageId, objectId: object.id, role: "snapshot" },
    update: {},
  });

  const next = {
    schema: "webclip-v1",
    url: content.url,
    finalUrl: fetched.finalUrl,
    status: "ready",
    title: article.title,
    siteName: article.siteName,
    byline: article.byline,
    excerpt: article.excerpt,
    fetchedAt: new Date().toISOString(),
    textChars: article.textChars,
    markdown: article.markdown,
    html: articleHtml,
    images: { total: localized.total, downloaded: localized.downloaded },
    snapshot: {
      objectId: object.id,
      sha256: fetched.sha256,
      bytes: fetched.raw.length,
      mime: "text/html",
    },
  };

  const written = await deps.pages.persistClip(pageId, revision, { title: article.title, content: next });
  if (!written) {
    const again = await deps.prisma.page.findUnique({ where: { id: pageId }, select: { revision: true } });
    if (!again) throw new CrawlTerminalError("CRAWL_PAGE_GONE", "剪藏页已被删除");
    if (!(await deps.pages.persistClip(pageId, again.revision, { title: article.title, content: next }))) {
      throw new Error("剪藏结果写入冲突（页面已变化），将重试");
    }
  }
  return { action: "index" };
}