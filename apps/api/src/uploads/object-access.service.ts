import { Inject, Injectable, NotFoundException, PayloadTooLargeException, UnsupportedMediaTypeException } from "@nestjs/common";
import type { Readable } from "node:stream";
import { env } from "../config/env";
import { PrismaService } from "../prisma/prisma.service";
import { AclService } from "../pages/acl.service";
import type { AclLevel } from "../pages/acl.service";
import { ObjectMissingError, STORAGE, type StoragePort } from "../storage/storage.port";
import type { AuthUser } from "../common/auth-context";

export interface ObjectStream {
  body: Buffer;
  mime: string;
  filename: string;
}

export interface ObjectMeta {
  mime: string;
  filename: string;
  storageKey: string;
  sha256: string;
  size: number;
}

/**
 * 原文件读取（接口设计 4.2/4.3，逐次鉴权）：M1 无分享链接，
 * 因此只看页面有效权限；`allow_download` 属于 M3 分享域，此处不适用。
 * 越权与不存在一律 404（错误码表：资源不存在或无权可见）。
 */
@Injectable()
export class ObjectAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly acl: AclService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async open(
    user: AuthUser,
    pageId: string,
    objectId: string,
    mode: "download" | "preview" | "convert",
  ): Promise<ObjectStream> {
    const meta = await this.resolve(user, pageId, objectId, mode);
    // 转换预览要把整份对象读进内存解包：先按 stat 卡体积，越限不读字节（上传上限可配到 500 MB，
    // 不设这道闸，一次点击就能在内存吃紧的机器上换到几百 MB 峰值）。
    if (mode === "convert") {
      const maxBytes = env.preview.convertMaxMb * 1024 * 1024;
      let size = 0;
      try {
        size = (await this.storage.stat(meta.storageKey)).size;
      } catch (err) {
        if (err instanceof ObjectMissingError) throw new NotFoundException("对象字节缺失，请校验存储");
        throw err;
      }
      if (size > maxBytes) {
        throw new PayloadTooLargeException(
          `文件 ${Math.round(size / 1048576)} MB 超过转换预览上限 ${env.preview.convertMaxMb} MB，请下载后本地打开`,
        );
      }
    }
    let body: Buffer;
    try {
      body = await this.storage.get(meta.storageKey);
    } catch (err) {
      // 落盘与登记不是同一事务，字节缺失要能被运维区分出来。
      if (err instanceof ObjectMissingError) throw new NotFoundException("对象字节缺失，请校验存储");
      throw err;
    }
    return { body, mime: meta.mime, filename: meta.filename };
  }

  /** 流式下载/预览的元信息：鉴权与 open 完全一致，size 取存储真实字节数（Range 计算用）。 */
  async openMeta(
    user: AuthUser,
    pageId: string,
    objectId: string,
    mode: "download" | "preview",
  ): Promise<ObjectMeta> {
    const meta = await this.resolve(user, pageId, objectId, mode);
    try {
      const { size } = await this.storage.stat(meta.storageKey);
      return { ...meta, size };
    } catch (err) {
      if (err instanceof ObjectMissingError) throw new NotFoundException("对象字节缺失，请校验存储");
      throw err;
    }
  }

  openStream(storageKey: string, range?: { start: number; end: number }): Promise<Readable> {
    return this.storage.getStream(storageKey, range);
  }

  private async resolve(
    user: AuthUser,
    pageId: string,
    objectId: string,
    mode: "download" | "preview" | "convert",
  ): Promise<Omit<ObjectMeta, "size">> {
    const level = await this.trashAwareLevel(user, pageId);
    if (level === "none") throw new NotFoundException("页面不存在或无权限");

    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { content: true },
    });
    const content = (page?.content ?? {}) as { filename?: string };
    const filename = content.filename ?? "file";

    // 对象必须确实挂在该页面上，否则拿别人的 objectId 也读不到字节（防 IDOR）。
    const link = await this.prisma.pageObject.findFirst({
      where: { pageId, objectId },
      select: { role: true },
    });
    if (!link) throw new NotFoundException("对象不属于该页面");

    const object = await this.prisma.object.findUnique({
      where: { id: objectId },
      select: { mime: true, storageKey: true, sha256: true },
    });
    if (!object) throw new NotFoundException("对象不存在");

    if (mode === "preview" && !ObjectAccessService.isPreviewable(object.mime)) {
      throw new UnsupportedMediaTypeException("该类型 M1 不提供在线预览，请下载后本地打开");
    }
    if (mode === "convert" && !ObjectAccessService.isDocx(object.mime) && !ObjectAccessService.isPptx(object.mime) && !ObjectAccessService.isCsv(object.mime, filename)) {
      throw new UnsupportedMediaTypeException("仅支持 .docx/.pptx 文档与 .csv/.tsv 表格转换预览");
    }
    return { mime: object.mime, filename, storageKey: object.storageKey, sha256: object.sha256 };
  }

  /**
   * 已删页在 effectiveLevel 里按不存在处理；回收站浏览需要读字节时，
   * 只在确认软删后按空间角色放行，未删页仍走原 ACL（不放宽）。
   */
  private async trashAwareLevel(user: AuthUser, pageId: string): Promise<AclLevel> {
    try {
      return await this.acl.effectiveLevel(user, pageId);
    } catch (err) {
      if (!(err instanceof NotFoundException)) throw err;
      return (await this.acl.trashReadLevel(user, pageId)) ?? "none";
    }
  }

  /** M1 原生预览：PDF/图片，音频走浏览器自带播放器（ASR 接入后音频才有正文可检索）。 */
  static isPreviewable(mime: string): boolean {
    return mime === "application/pdf" || mime.startsWith("image/") || mime.startsWith("audio/");
  }

  /** 表格预览按扩展名兜底：浏览器上传的 csv 常被声明成 text/plain。 */
  static isCsv(mime: string, filename: string): boolean {
    return (
      mime === "text/csv" ||
      mime === "text/tab-separated-values" ||
      mime === "application/csv" ||
      /\.(csv|tsv)$/i.test(filename)
    );
  }

  static isDocx(mime: string): boolean {
    return mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }

  /**
   * pptx 只认 MIME，不像 csv 那样按扩展名兜底：docx 与 pptx 同为 zip 包，
   * 浏览器把 pptx 报成 docx 的 MIME 时会进错渲染器，宁可回落到下载。
   */
  static isPptx(mime: string): boolean {
    return mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }

  /** RFC 5987：中文名走 filename*，同时给 ASCII 回退名。 */
  static disposition(mode: "download" | "preview", filename: string): string {
    const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
    return `${mode === "download" ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
  }
}
