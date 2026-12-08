import { Injectable, Logger } from "@nestjs/common";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";
import { OCR_IMAGE_EXTS, uuidv7 } from "@kh/shared";
import { DIAGRAM_FORMAT_SET, DIAGRAM_FORMATS, mxGraphToText } from "./diagram-text";
import { env } from "../config/env";

/** 解析产物的一个可索引单元：PDF/PPTX 带单元序号，DOCX 为整篇（无页概念）。 */
export interface ParsedPage {
  pageNo?: number;
  text: string;
}

export interface ParsedDocument {
  format: string;
  pages: ParsedPage[];
  warnings: string[];
  meta: Record<string, unknown>;
}

/** 内联批处理的一项：id 用 objects.id（内容寻址，天然幂等）。 */
export interface OcrBatchItem {
  id: string;
  body: Buffer;
  format: string;
}

export interface OcrBatchResult {
  id: string;
  text: string;
  chars: number;
  error: string | null;
}

/** 重试也不会变好的错误（加密、格式不支持、解析器缺失）：任务直接落 failed。 */
export class ParseTerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ParseTerminalError";
  }
}

interface ParseOutcome {
  document?: ParsedDocument;
  code?: string;
  message?: string;
}

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

/** 只在开启 KH_OCR 后才抽取的格式：图片正文全靠识别（未开启时仍走描述检索 F-11）。 */
export const OCR_IMAGE_FORMATS = new Set<string>(OCR_IMAGE_EXTS);

/** 人工识别准入格式：PDF 也可能是扫描件，与图片同列。 */
export const MANUAL_OCR_FORMATS = new Set<string>(["pdf", ...OCR_IMAGE_EXTS]);

/** 只在开启 KH_ASR 后才抽取的音频格式；解码由 .venv-asr 的 PyAV 负责（m4a/aac 手机录音也可）。 */
export const AUDIO_FORMATS = new Set(["wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "webm"]);

/**
 * 文本抽取端口实现：把对象字节交给 Python 解析器（tools/parser/parse.py）子进程，
 * 结果读回临时 JSON。产物可能几十 MB，故只从文件读，不依赖 stdout 缓冲。
 * 解释器优先用 KH_PARSER_PY，否则退回仓库内 .venv-parser（Linux / Windows 两种布局）。
 * 需要识别的作业（图片、含无文本层的 PDF）改用 KH_OCR_PY/.venv-ocr——识别器与解析器分装在两个虚拟环境。
 */
@Injectable()
export class ParserService {
  private readonly log = new Logger(ParserService.name);
  private readonly script = env.parser.script || path.join(REPO_ROOT, "tools", "parser", "parse.py");

  /** 可用格式（设计 3.3.4）；其余走描述检索（F-11）。图片需 KH_OCR=1，判定见 supports()。 */
  static readonly supported = new Set(["pdf", "docx", "pptx"]);

  /** 该格式本次是否会真正抽取（Worker 据此决定抽取还是跳过）。 */
  supports(format: string): boolean {
    return (
      ParserService.supported.has(format) ||
      DIAGRAM_FORMAT_SET.has(format) ||
      (env.parser.ocr && OCR_IMAGE_FORMATS.has(format)) ||
      (env.parser.asr && AUDIO_FORMATS.has(format))
    );
  }

  private needsOcr(format: string, forceOcr?: boolean): boolean {
    return (!!env.parser.ocr || !!forceOcr) && (format === "pdf" || OCR_IMAGE_FORMATS.has(format));
  }

  /**
   * 识别环境当前是否可用。人工入口在入队前问一次：环境不在就该 400，
   * 而不是把一条本来健康的摄取任务送去吃 `PARSE_ENV_MISSING` 终端错误。
   */
  static ocrAvailable(): boolean {
    return env.parser.ocr && ParserService.ocrPython() !== null;
  }

  private static ocrPython(): string | null {
    if (env.parser.ocrPython) return existsSync(env.parser.ocrPython) ? env.parser.ocrPython : null;
    const candidates = [
      path.join(REPO_ROOT, ".venv-ocr", "bin", "python"),
      path.join(REPO_ROOT, ".venv-ocr", "Scripts", "python.exe"),
    ];
    return candidates.find((c) => existsSync(c)) ?? null;
  }

  private needsAsr(format: string): boolean {
    return env.parser.asr && AUDIO_FORMATS.has(format);
  }

  private interpreter(mode: "parse" | "ocr" | "asr"): string | null {
    if (mode === "ocr") return ParserService.ocrPython();
    if (mode === "asr") {
      if (env.parser.asrPython) return existsSync(env.parser.asrPython) ? env.parser.asrPython : null;
      const candidates = [
        path.join(REPO_ROOT, ".venv-asr", "bin", "python"),
        path.join(REPO_ROOT, ".venv-asr", "Scripts", "python.exe"),
      ];
      return candidates.find((c) => existsSync(c)) ?? null;
    }
    if (env.parser.python) return existsSync(env.parser.python) ? env.parser.python : null;
    const candidates = [
      path.join(REPO_ROOT, ".venv-parser", "bin", "python"),
      path.join(REPO_ROOT, ".venv-parser", "Scripts", "python.exe"),
    ];
    return candidates.find((c) => existsSync(c)) ?? null;
  }

  static formatOf(mime: string, filename: string): string {
    const byMime: Record<string, string> = {
      "application/pdf": "pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/tiff": "tif",
      "image/bmp": "bmp",
      "audio/wav": "wav",
      "audio/x-wav": "wav",
      "audio/wave": "wav",
      "audio/mpeg": "mp3",
      "audio/mp3": "mp3",
      "audio/mp4": "m4a",
      "audio/x-m4a": "m4a",
      "audio/m4a": "m4a",
      "audio/aac": "aac",
      "audio/flac": "flac",
      "audio/x-flac": "flac",
      "audio/ogg": "ogg",
      "audio/opus": "opus",
      "audio/webm": "webm",
    };
    if (byMime[mime]) return byMime[mime]!;
    // MIME 缺失/错报时按扩展名兜底（图片常在移动端只带 octet-stream）。
    const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
    return ["pdf", "docx", "pptx", "xlsx", ...Object.keys(DIAGRAM_FORMATS), ...OCR_IMAGE_FORMATS, ...AUDIO_FORMATS].includes(ext)
      ? ext
      : "";
  }

  /** `forceOcr`：人工入口在 `KH_OCR=0` 时也要能识别（环境可用性由入队前 `ocrAvailable()` 把关）。 */
  async parse(body: Buffer, format: string, opts?: { forceOcr?: boolean }): Promise<ParsedDocument> {
    // mxGraph 的结构本身就是文本：纯 Node 抽取，不进解析器环境，也不受 KH_OCR/KH_ASR 开关影响。
    if (DIAGRAM_FORMAT_SET.has(format)) {
      const d = mxGraphToText(body);
      if (d.terminal) throw new ParseTerminalError(d.terminal.code, d.terminal.message);
      return { format, pages: d.pages, warnings: d.warnings, meta: d.meta };
    }
    const ocr = this.needsOcr(format, opts?.forceOcr);
    const asr = this.needsAsr(format);
    const mode = ocr ? "ocr" : asr ? "asr" : "parse";
    const python = this.interpreter(mode);
    const needed = mode === "ocr" ? "KH_OCR_PY/.venv-ocr" : mode === "asr" ? "KH_ASR_PY/.venv-asr" : ".venv-parser";
    if (!python) throw new ParseTerminalError("PARSE_ENV_MISSING", `解析器解释器不可用（${needed}）`);

    const dir = path.resolve(env.parser.tmpRoot, uuidv7());
    const input = path.join(dir, `in.${format}`);
    const output = path.join(dir, "out.json");
    await fs.mkdir(dir, { recursive: true });
    try {
      await fs.writeFile(input, body);
      const outcome = await this.run(dir, python, input, output, format, ocr, asr);
      if (outcome.document) return outcome.document;
      throw new ParseTerminalError(outcome.code ?? "PARSE_FAILED", outcome.message ?? "解析失败");
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private run(
    workDir: string,
    python: string,
    input: string,
    output: string,
    format: string,
    ocr: boolean,
    asr: boolean,
  ): Promise<ParseOutcome> {
    return new Promise((resolve, reject) => {
      const args = [this.script, "--input", input, "--output", output, "--format", format];
      if (ocr) args.push("--ocr", "--ocr-max-pages", String(env.parser.ocrMaxPages));
      if (asr) args.push("--asr", "--asr-max-seconds", String(env.parser.asrMaxSeconds));
      execFile(
        python,
        args,
        { timeout: env.parser.timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, cwd: workDir },
        async (err, stdout, stderr) => {
          const text = `${stdout ?? ""}${stderr ?? ""}`;
          if (err && (err as { killed?: boolean }).killed) {
            resolve({ code: "PARSE_TIMEOUT", message: `解析超时 ${env.parser.timeoutMs}ms` });
            return;
          }
          if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
            reject(new ParseTerminalError("PARSE_ENV_MISSING", `无法启动解析器：${python}`));
            return;
          }
          if (err) {
            const terminal = text.match(/kh-parse-error:\s*([A-Z_]+)\s*(.*)/);
            if (terminal) resolve({ code: terminal[1], message: terminal[2] || "解析失败" });
            else resolve({ code: "PARSE_FAILED", message: (err.message + " " + text).slice(0, 300) });
            return;
          }
          try {
            const raw = JSON.parse(await fs.readFile(output, "utf8")) as {
              format: string;
              pages: { page_no?: number; text?: string }[];
              warnings?: string[];
              meta?: Record<string, unknown>;
            };
            resolve({
              document: {
                format: raw.format,
                pages: (raw.pages ?? []).map((p) => ({
                  ...(p.page_no ? { pageNo: p.page_no } : {}),
                  text: p.text ?? "",
                })),
                warnings: raw.warnings ?? [],
                meta: raw.meta ?? {},
              },
            });
          } catch (e) {
            this.log.warn(`解析产物不可读: ${String(e)}`);
            resolve({ code: "PARSE_FAILED", message: `解析产物不可读：${String(e)}` });
          }
        },
      );
    });
  }

  /**
   * 一次子进程识别多张图（纯图页正文图）。RapidOCR 载入约 1.5 s/次，逐图起进程会让
   * 一页 20 图白烧 30 s，故 Python 侧提供 `--batch` 清单模式，引擎在进程内只初始化一次。
   * 只有"整批跑不起来"才抛终端错误；单张图失败由 Python 收敛成该条目的 error，调用方按图降级。
   */
  async ocrBatch(items: OcrBatchItem[]): Promise<OcrBatchResult[]> {
    if (!items.length) return [];
    const python = ParserService.ocrPython();
    if (!python) throw new ParseTerminalError("PARSE_ENV_MISSING", "识别环境不可用（KH_OCR_PY/.venv-ocr）");

    const dir = path.resolve(env.parser.tmpRoot, uuidv7());
    const manifest = path.join(dir, "manifest.json");
    const output = path.join(dir, "out.json");
    await fs.mkdir(dir, { recursive: true });
    try {
      const entries: { id: string; path: string; format: string }[] = [];
      for (const it of items) {
        const file = path.join(dir, `${it.id}.${it.format}`);
        await fs.writeFile(file, it.body);
        entries.push({ id: it.id, path: file, format: it.format });
      }
      await fs.writeFile(manifest, JSON.stringify({ items: entries }), "utf8");

      const started = Date.now();
      const failure = await new Promise<string | null>((resolve, reject) => {
        execFile(
          python,
          [this.script, "--batch", manifest, "--output", output],
          { timeout: this.batchTimeoutMs(items.length), killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, cwd: dir },
          (err, stdout, stderr) => {
            if (!err) return resolve(null);
            if ((err as { killed?: boolean }).killed) return resolve(`识别超时 ${this.batchTimeoutMs(items.length)}ms`);
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              reject(new ParseTerminalError("PARSE_ENV_MISSING", `无法启动识别器：${python}`));
              return;
            }
            const text = `${stdout ?? ""}${stderr ?? ""}`;
            const terminal = text.match(/kh-parse-error:\s*([A-Z_]+)\s*(.*)/);
            resolve(terminal ? `${terminal[1]} ${terminal[2] ?? ""}`.trim() : `识别批处理失败：${(err.message + " " + text).slice(0, 200)}`);
          },
        );
      });
      if (failure) throw new ParseTerminalError("OCR_BATCH_FAILED", failure);

      const raw = JSON.parse(await fs.readFile(output, "utf8")) as {
        schema?: string;
        results?: { id?: string; text?: string; chars?: number; error?: string | null }[];
      };
      if (raw.schema !== "kh-ocr-batch-v1" || !Array.isArray(raw.results)) throw new ParseTerminalError("OCR_BATCH_FAILED", "识别产物格式不符");
      const byId = new Map(raw.results.map((r) => [String(r.id ?? ""), r]));
      this.log.log(`内联识别完成 images=${items.length} ms=${Date.now() - started} hit=${[...byId.values()].filter((r) => !r.error && (r.chars ?? 0) > 0).length}`);
      return items.map((it) => {
        const r = byId.get(it.id);
        if (!r) return { id: it.id, text: "", chars: 0, error: "RESULT_MISSING" };
        return { id: it.id, text: r.text ?? "", chars: typeof r.chars === "number" ? r.chars : (r.text ?? "").length, error: r.error ?? null };
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** 批处理超时：基础预算沿用单文档解析上限，再按图数加钱（实测批内 ~1.2 s/图，取 5 s/图留解码余量）。 */
  private batchTimeoutMs(count: number): number {
    return Math.max(env.parser.timeoutMs, 60_000 + count * 5_000);
  }
}
