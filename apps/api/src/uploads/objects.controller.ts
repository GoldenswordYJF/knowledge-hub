import { Controller, Get, Param, Req, Res, UnsupportedMediaTypeException } from "@nestjs/common";
import type { Request, Response } from "express";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { csvToTable, type CsvPreview } from "./csv-preview";
import { docxToHtml } from "./docx-preview";
import { ObjectAccessService, type ObjectMeta } from "./object-access.service";
import { PptxPreviewError, pptxToHtml } from "./pptx-preview";

/** 原文件下载与原生预览（接口设计 4.3）：逐次鉴权，不缓存。 */
@Controller("pages/:pageId/objects/:objectId")
export class ObjectsController {
  constructor(private readonly objects: ObjectAccessService) {}

  @Get("download")
  async download(
    @CurrentUser() user: AuthUser,
    @Param("pageId") pageId: string,
    @Param("objectId") objectId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const meta = await this.objects.openMeta(user, pageId, objectId, "download");
    await this.sendStream(req, res, meta, "download");
  }

  @Get("preview")
  async preview(
    @CurrentUser() user: AuthUser,
    @Param("pageId") pageId: string,
    @Param("objectId") objectId: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const meta = await this.objects.openMeta(user, pageId, objectId, "preview");
    await this.sendStream(req, res, meta, "preview");
  }

  /** Word 在线预览：服务端转 HTML，前端只渲染已消毒片段。 */
  @Get("docx")
  async docx(
    @CurrentUser() user: AuthUser,
    @Param("pageId") pageId: string,
    @Param("objectId") objectId: string,
  ): Promise<{ html: string; filename: string; messages: string[] }> {
    const f = await this.objects.open(user, pageId, objectId, "convert");
    const { html, messages } = await docxToHtml(f.body);
    return { html, filename: f.filename, messages };
  }

  /** PPT 在线预览：服务端解 OOXML 包按页出 HTML（环境无 LibreOffice，不走转 PDF），前端只渲染已消毒片段。 */
  @Get("pptx")
  async pptx(
    @CurrentUser() user: AuthUser,
    @Param("pageId") pageId: string,
    @Param("objectId") objectId: string,
  ): Promise<{ html: string; filename: string; messages: string[] }> {
    const f = await this.objects.open(user, pageId, objectId, "convert");
    try {
      const { html, messages } = await pptxToHtml(f.body);
      return { html, filename: f.filename, messages };
    } catch (err) {
      // 解不开/越限属于「这份文件没法在线看」，不是服务故障：给 415 带原因，前端提示下载。
      if (err instanceof PptxPreviewError) throw new UnsupportedMediaTypeException(err.message);
      throw err;
    }
  }

  /** CSV/TSV 在线预览：服务端判定编码/分隔符/换行并切成矩阵，前端只做渲染。 */
  @Get("csv")
  async csv(
    @CurrentUser() user: AuthUser,
    @Param("pageId") pageId: string,
    @Param("objectId") objectId: string,
  ): Promise<CsvPreview & { filename: string }> {
    const f = await this.objects.open(user, pageId, objectId, "convert");
    return { ...csvToTable(f.body), filename: f.filename };
  }

  /** 单段 Range：合法 206，不可满足 416，语法无效/多段忽略回 200；If-Range 不匹配整文件。 */
  private async sendStream(req: Request, res: Response, meta: ObjectMeta, mode: "download" | "preview"): Promise<void> {
    const etag = `"${meta.sha256}"`;
    res.setHeader("Content-Type", meta.mime);
    res.setHeader("Content-Disposition", ObjectAccessService.disposition(mode, meta.filename));
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (meta.mime === "image/svg+xml") {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }
    // 内容寻址键会被多个页面/空间共享，按 URL 缓存会造成跨权限泄漏。
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("ETag", etag);

    const ifRange = req.header("if-range");
    const rangeAllowed = ifRange === undefined || ifRange === etag;
    const range = rangeAllowed ? parseRange(req.header("range"), meta.size) : null;
    if (range === "unsatisfiable") {
      res.status(416).setHeader("Content-Range", `bytes */${meta.size}`);
      res.json({ error: { code: "RANGE_NOT_SATISFIABLE", message: "请求范围不可满足" } });
      return;
    }
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${meta.size}`);
      res.setHeader("Content-Length", String(range.end - range.start + 1));
    } else {
      res.setHeader("Content-Length", String(meta.size));
    }
    const stream = await this.objects.openStream(meta.storageKey, range ?? undefined);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }
}

type ParsedRange = { start: number; end: number } | null | "unsatisfiable";

/** bytes=start-end | N- | -N；end 含端点。多段/语法无效 → null（忽略，回 200 整文件）。 */
function parseRange(header: string | undefined, size: number): ParsedRange {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (start > end) return "unsatisfiable";
  return { start, end };
}
