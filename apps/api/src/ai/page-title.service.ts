import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { AuthUser } from "../common/auth-context";
import { PrismaService } from "../prisma/prisma.service";
import { AclService } from "../pages/acl.service";
import { GateError } from "../model/gate-error";
import { ModelGatewayService, type ResolvedRoute } from "../model/model-gateway.service";
import { streamCompletion, type ChatMessage } from "./chat-client";

const EXCERPT_CHARS = 6000;
const TITLE_CLAMP = 40;

const SYSTEM_PROMPT =
  "你是知识库编辑助手。根据文档正文为文档起一个准确、具体、便于检索的中文标题。" +
  "要求：不超过 24 个字；保留关键实体、版本号与数字；只输出标题本身，不要引号、书名号、序号、前缀或句号。";

/**
 * 文档管理「AI 推荐名字」：优先取索引分块（各类文档统一），
 * 未索引时回落到 content.markdown / content.html / 文件解析页文本。
 * 权限与重命名一致（editor），避免给只读用户白耗模型额度。
 */
@Injectable()
export class PageTitleService {
  private readonly log = new Logger(PageTitleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    private readonly gateway: ModelGatewayService,
  ) {}

  async suggest(user: AuthUser, pageId: string) {
    await this.acl.assertCan(user, pageId, "editor");
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { id: true, spaceId: true, title: true, indexVersion: true, content: true, deletedAt: true },
    });
    if (!page || page.deletedAt) {
      throw new NotFoundException({ code: "NOT_FOUND", message: "页面不存在" });
    }
    const excerpt = await this.excerpt(page);
    if (!excerpt) {
      throw new HttpException(
        { code: "PAGE_EMPTY", message: "页面暂无可用于总结的正文，无法推荐标题" },
        HttpStatus.CONFLICT,
      );
    }

    const route = await this.resolveRoute(page.spaceId);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `原标题：${page.title}\n\n正文节选：\n${excerpt}\n\n请给出一个更准确的新标题。`,
        },
      ];
      const out = await streamCompletion({
        url: chatUrl(route.apiBaseUrl),
        ...(route.apiKey ? { apiKey: route.apiKey } : {}),
        model: route.model,
        messages,
        temperature: 0.3,
        enableThinking: false,
        maxTokens: 64,
        signal: ctrl.signal,
        firstTokenMs: 20_000,
        hardMs: 30_000,
        onDelta: () => undefined,
      });
      const title = cleanTitle(out.text);
      if (!title) {
        throw new HttpException(
          { code: "MODEL_EMPTY", message: "模型未返回可用标题，请重试" },
          HttpStatus.BAD_GATEWAY,
        );
      }
      return { title, current: page.title, changed: title !== page.title, model: route.model };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      if (err instanceof GateError) {
        throw new HttpException({ code: err.code, message: err.message }, HttpStatus.SERVICE_UNAVAILABLE);
      }
      this.log.warn(`推荐标题失败 page=${pageId}: ${String(err)}`);
      throw new HttpException(
        { code: "MODEL_UNAVAILABLE", message: "标题推荐服务暂不可用，请稍后重试" },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveRoute(spaceId: string): Promise<ResolvedRoute> {
    try {
      return await this.gateway.resolve("global", "", "assist", { spaceIds: [spaceId] });
    } catch (err) {
      if (!(err instanceof GateError) || err.code !== "MODEL_ROUTE_UNSET") throw err;
      return this.gateway.resolve("global", "", "chat", { spaceIds: [spaceId] });
    }
  }

  private async excerpt(page: {
    id: string;
    indexVersion: number;
    content: unknown;
  }): Promise<string> {
    const rows = await this.prisma.chunk.findMany({
      where: { pageId: page.id, indexVersion: page.indexVersion },
      orderBy: { ordinal: "asc" },
      take: 40,
      select: { text: true },
    });
    let text = rows.map((r) => r.text).join("\n\n");
    if (!text.trim()) text = contentText(page.content);
    return text.replace(/\s+/g, " ").trim().slice(0, EXCERPT_CHARS);
  }
}

function chatUrl(apiBaseUrl: string): string {
  let base = apiBaseUrl.replace(/\/+$/, "");
  if (!/\/v\d+$/i.test(base)) base = `${base}/v1`;
  return `${base}/chat/completions`;
}

function contentText(raw: unknown): string {
  const c = (raw ?? {}) as { markdown?: unknown; html?: unknown; pages?: unknown };
  if (typeof c.markdown === "string" && c.markdown.trim()) return c.markdown;
  if (typeof c.html === "string") return stripHtml(c.html);
  if (Array.isArray(c.pages)) {
    return c.pages
      .map((p) => (p && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
      .join("\n");
  }
  return "";
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

/** 取首行、去前缀/包裹引号与结尾标点，避免把「标题：『…』。」直接写进标题栏。 */
function cleanTitle(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0) ?? "";
  let t = line.replace(/^(新)?标题[:：]\s*/u, "").trim();
  t = t.replace(/^#+\s*/, "").replace(/^[*_`]+|[*_`]+$/g, "").trim();
  t = t.replace(/^[\s"'“”‘’「」『』《》【】\[\]()（）]+/u, "");
  t = t.replace(/[\s"'“”‘’「」『』《》【】\[\]()（）]+$/u, "");
  t = t.replace(/[。.!！?？；;，,、]+$/u, "").trim();
  return t.slice(0, TITLE_CLAMP);
}
