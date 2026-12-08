import { BadRequestException, PayloadTooLargeException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { AUDIO_FORMATS, OCR_IMAGE_FORMATS } from "../parser/parser.service";
import { env } from "../config/env";

const TEXT_MIMES = new Set([
  "text/markdown",
  "text/plain",
  "text/csv",
  "application/json",
  "application/xml",
  "application/x-yaml",
]);
// 三期 T0.5：mermaid 源码就是纯文本，直接 passthrough 入库即可检索。
const TEXT_EXT = /\.(md|markdown|txt|csv|json|ya?ml|xml|log|mmd|mermaid)$/i;
// drawio 名义上是 XML，但内联样式会把正文淹掉，必须走 Worker 的节点/连线抽取（diagram-text.ts）。
const DIAGRAM_EXT = new Set(["drawio"]);

/** 扩展名 → 解析器名（写入 ingestion_jobs.parser，Worker 据此决定抽取分支）。 */
const PARSER_BY_EXT: Record<string, string> = {
  pdf: "pypdfium2",
  docx: "python-docx",
  pptx: "python-pptx",
};

export interface PreparedUpload {
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  storageKey: string;
  buffer: Buffer;
  /** 文本类：正文可直接入库索引；否则须交由解析 Worker 处理。 */
  isText: boolean;
  /** 无解析器支持的格式走描述检索（F-11），故恒有值。 */
  parser: string;
  markdown: string;
}

/** 无 buffer 的格式分类（A.4 init 仅有 filename/mime 时用）：MIME/扩展名推断 + 解析器选择。 */
export interface FormatClass {
  filename: string;
  mime: string;
  ext: string;
  isText: boolean;
  parser: string;
}

export function classifyFormat(filename: string, declaredMime: string | undefined): FormatClass {
  const safe = sanitizeFilename(filename);
  const mime = sniffMime(safe, declaredMime);
  const ext = extensionOf(safe);
  const isDiagram = DIAGRAM_EXT.has(ext);
  const isText = !isDiagram && (TEXT_MIMES.has(mime) || TEXT_EXT.test(safe));
  return {
    filename: safe,
    mime,
    ext,
    isText,
    parser: isText
      ? "markdown-passthrough"
      : (PARSER_BY_EXT[ext] ??
        (isDiagram
          ? "mxgraph-text"
          : env.parser.ocr && OCR_IMAGE_FORMATS.has(ext)
            ? "ocr-rapidocr"
            : env.parser.asr && AUDIO_FORMATS.has(ext)
              ? "asr-paraformer"
              : "description-only")),
  };
}

/** MIME/扩展名推断、sha256 与存储键派生集中一处，便于替换驱动与解析器。 */
export function prepareUpload(
  filename: string,
  declaredMime: string | undefined,
  buffer: Buffer,
  maxBytes: number,
): PreparedUpload {
  if (buffer.byteLength === 0) throw new BadRequestException("空文件不可上传");
  if (buffer.byteLength > maxBytes) {
    throw new PayloadTooLargeException(`文件超过上限 ${Math.floor(maxBytes / 1024 / 1024)} MB`);
  }
  const cls = classifyFormat(filename, declaredMime);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return {
    filename: cls.filename,
    mime: cls.mime,
    size: buffer.byteLength,
    sha256,
    storageKey: objectKey(sha256, cls.filename),
    buffer,
    isText: cls.isText,
    parser: cls.parser,
    markdown: cls.isText ? buffer.toString("utf8").replace(/^﻿/, "") : "",
  };
}

function extensionOf(filename: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(filename);
  return m ? m[1]!.toLowerCase() : "";
}

/** 存储键只由 sha256 派生：同名不同内容不互相覆盖，同内容必然复用同一键。 */
export function objectKey(sha256: string, filename: string): string {
  const m = /\.[A-Za-z0-9]{1,8}$/.exec(filename);
  const ext = m ? m[0].toLowerCase() : "";
  return `source/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}${ext}`;
}

/** 只取最后一段路径并限定字符集，避免把客户端字符串直接拼进文件名或路径。 */
function sanitizeFilename(filename: string): string {
  const base = (filename || "unnamed").replace(/\\/g, "/").split("/").pop() ?? "unnamed";
  const cleaned = base.replace(/[^\p{L}\p{N}._\- ]+/gu, "").trim();
  return (cleaned || "unnamed").slice(0, 180);
}

function sniffMime(filename: string, declared?: string): string {
  const d = ((declared ?? "").split(";")[0] ?? "").trim().toLowerCase();
  if (d && d !== "application/octet-stream") return d;
  if (TEXT_EXT.test(filename)) {
    return /\.(md|markdown)$/i.test(filename) ? "text/markdown" : "text/plain";
  }
  return d || "application/octet-stream";
}

/** OpenXML 办公文档与 zip 同为 PK 容器，magic 互相兼容。 */
const OFFICE_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/zip",
]);

/** 从头部字节嗅探实际类型（评审#8）；文本/未知无 magic 返回 null。 */
export function sniffMagic(head: Buffer): string | null {
  if (head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return "application/pdf";
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && head.subarray(0, 6).toString("latin1") === "GIF87a") return "image/gif";
  if (head.length >= 6 && head.subarray(0, 6).toString("latin1") === "GIF89a") return "image/gif";
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return "application/zip";
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return "application/gzip";
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WAVE") return "audio/wav";
  if (head.length >= 3 && head.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
  if (head.length >= 8 && head.subarray(4, 8).toString("latin1") === "ftyp") return "video/mp4";
  return null;
}

/**
 * 申报 mime 与实际 magic 是否相容。文本/octet-stream 无 magic 不判矛盾；
 * 已知二进制类型互斥（如申报 image/png 实为 PDF）→ false，complete 据此 422。
 */
export function magicMatches(declaredMime: string, head: Buffer): boolean {
  const actual = sniffMagic(head);
  if (!actual) return true;
  const d = (declaredMime.split(";")[0] ?? "").trim().toLowerCase();
  if (!d || d === "application/octet-stream" || d.startsWith("text/")) return true;
  if (d === actual) return true;
  if (OFFICE_MIMES.has(d) && OFFICE_MIMES.has(actual)) return true;
  return false;
}
