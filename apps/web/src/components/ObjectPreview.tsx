import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api, ApiError, fmtBytes } from "../api";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export type PreviewKind = "pdf" | "docx" | "pptx" | "image" | "csv" | "audio";

/** 与 `apps/api/src/parser/parser.service.ts` 的 `OCR_IMAGE_FORMATS` 同一集合（服务端为准，越界会 400）。 */
const OCR_EXT_RE = /\.(png|jpe?g|webp|tiff?|bmp)$/i;

/**
 * 「识别文字」只对能解码成位图的格式开：gif/svg/avif/ico 虽然能预览，
 * 但 RapidOCR/PIL 取不到正文，点了只会白跑一趟。
 */
export function manualOcrSupported(kind: PreviewKind | null, filename?: string): boolean {
  if (kind === "pdf") return true;
  return kind === "image" && OCR_EXT_RE.test(filename ?? "");
}

type OcrJob = { status: string; errorMessage: string | null; errorCode: string | null };

export type CsvTable = {
  header: string[];
  rows: string[][];
  columns: number;
  records: number;
  returned: number;
  ragged: number;
  delimiter: string;
  delimiterLabel: string;
  lineEnding: string;
  lineEndingLabel: string;
  lineEndings: { crlf: number; lf: number; cr: number };
  encoding: string;
  byteTruncated: boolean;
  messages: string[];
  filename: string;
};

const IMAGE_EXT = /\.(bmp|jpg|jpeg|png|gif|webp|svg|ico|avif)$/i;
const UNPREVIEWABLE_IMAGE = /^image\/(tiff?|heic|heif)$/i;
const CSV_EXT = /\.(csv|tsv)$/i;
const AUDIO_EXT = /\.(wav|mp3|m4a|aac|flac|ogg|opus|webm)$/i;

export function previewKind(mime: string, filename?: string): PreviewKind | null {
  const name = (filename ?? "").toLowerCase();
  if (mime === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (mime === DOCX_MIME || name.endsWith(".docx")) return "docx";
  if (mime === PPTX_MIME || name.endsWith(".pptx")) return "pptx";
  if (CSV_EXT.test(name) || mime === "text/csv" || mime === "text/tab-separated-values") return "csv";
  if (UNPREVIEWABLE_IMAGE.test(mime)) return null;
  if (mime.startsWith("audio/") || AUDIO_EXT.test(name)) return "audio";
  if (mime.startsWith("image/") || IMAGE_EXT.test(name)) return "image";
  return null;
}

/** 按 jobId 轮询终态：50 页扫描件按 2.5–4.3 s/页实测要 2–4 分钟，60 s 窗口会在目标场景里必然超时。 */
async function waitOcrJob(jobId: string): Promise<OcrJob | null> {
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const j = await api<OcrJob>(`/jobs/${jobId}`);
    if (j.status === "ready" || j.status === "failed" || j.status === "cancelled") return j;
  }
  return null;
}

/** 人工识别/自动识别写入 `content.parse` 的元数据 + `content.pages[].text`。 */
export type Recognized = { label: string; text: string; meta: string };

/**
 * 只对「识别出来源是 OCR/ASR」的三类文件给摘要面板：
 * 图片看 meta.ocr_chars（有正文即 OCR），纯图 PDF 看 ocr_pages_done>0，音频看 ASR 引擎/段数。
 * 带文本层的 PDF 不走面板（正文本来就能在原文里看到）。
 */
export function recognizedText(
  kind: PreviewKind,
  content?: { pages?: unknown; parse?: unknown } | null,
): Recognized | null {
  const parse = (content?.parse ?? {}) as { meta?: Record<string, unknown> };
  const meta = parse.meta ?? {};
  const units = Array.isArray(content?.pages) ? (content!.pages as { text?: string }[]) : [];
  const text = parsedText(content);
  if (!text) return null;
  const chars = text.replace(/\s+/g, "").length;
  if (kind === "image") {
    return { label: "识别内容", text, meta: `OCR · ${chars} 字` };
  }
  if (kind === "audio") {
    const segs = Number(meta.segments ?? units.length) || units.length;
    const dur = Number(meta.duration_s);
    const time = Number.isFinite(dur) && dur > 0 ? ` · ${Math.floor(dur / 60)}:${String(Math.round(dur % 60)).padStart(2, "0")}` : "";
    return { label: "语音转写", text, meta: `ASR · ${segs} 段${time}` };
  }
  if (kind === "pdf") {
    const done = Number(meta.ocr_pages_done ?? 0);
    if (!(done > 0)) return null;
    const all = Number(meta.page_count ?? units.length) || units.length;
    return { label: "识别内容", text, meta: `OCR · ${done}/${all} 页 · ${chars} 字` };
  }
  return null;
}

/** 二进制文件的抽取正文落在 `content.pages[].text`（`markdown` 只给文本类文件），摘要面板与 drawio 正文共用这一条链。 */
export function parsedText(content?: { pages?: unknown } | null): string {
  const units = Array.isArray(content?.pages) ? (content!.pages as { text?: string }[]) : [];
  return units
    .map((u) => (u.text ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

/** 摘要默认折三行；超过一屏再给展开。 */
function ExtractPanel({ rec }: { rec: Recognized }) {
  const [open, setOpen] = useState(false);
  const long = rec.text.length > 220;
  return (
    <section className={`extract ${open ? "open" : ""}`} aria-label={rec.label}>
      <div className="extract-head">
        <b>{rec.label}</b>
        <span className="extract-meta">{rec.meta}</span>
        {long && (
          <button className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)}>
            {open ? "收起" : "展开"}
          </button>
        )}
      </div>
      <div className="extract-body">{long && !open ? `${rec.text.slice(0, 220)}…` : rec.text}</div>
    </section>
  );
}

/** 原文件预览直接嵌入阅读区：PDF 走浏览器阅读器，图片可缩放，DOCX 由服务端转 HTML。 */export function ObjectPreview({
  pageId,
  objectId,
  kind,
  filename,
  size,
  canOcr,
  recognized,
  onIngested,
  anchor,
}: {
  pageId: string;
  objectId: string;
  kind: PreviewKind;
  filename: string;
  size?: number | string;
  anchor?: Record<string, unknown>;
  /** 空间 admin（或系统管理员）才给识别入口。 */
  canOcr?: boolean;
  /** OCR/ASR 识别正文摘要；无识别结果时为空。 */
  recognized?: Recognized | null;
  /** 识别写了新正文后让阅读区重新拉一次页面。 */
  onIngested?: () => void;
}) {
  const base = `/pages/${pageId}/objects/${objectId}`;
  const [html, setHtml] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const [table, setTable] = useState<CsvTable | null>(null);
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState(false);
  const [nat, setNat] = useState({ w: 0, h: 0 });
  const [stageH, setStageH] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const panDrag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [ocr, setOcr] = useState<{ busy: boolean; msg: string; bad: boolean }>({ busy: false, msg: "", bad: false });

  /** 提交一次人工识别并按 jobId 轮询终态（2 s × 150 次；50 页扫描件按实测 2.5–4.3 s/页要 2–4 分钟）。 */
  const startOcr = async () => {
    setOcr({ busy: true, msg: "识别中…", bad: false });
    try {
      const r = await api<{ jobId: string }>(`/admin/pages/${pageId}/rebuild-index`, {
        method: "POST",
        body: { scope: "page", pageId, forceOcr: "ocr" },
      });
      const job = await waitOcrJob(r.jobId);
      if (!job) {
        setOcr({ busy: false, msg: "任务还在排队，可在管理页「任务与索引」跟踪", bad: false });
        return;
      }
      if (job.status === "failed") {
        setOcr({ busy: false, msg: `识别失败：${job.errorMessage ?? job.errorCode ?? "未知原因"}`, bad: true });
        return;
      }
      setOcr({
        busy: false,
        msg: job.errorMessage ? `识别结束：${job.errorMessage}` : "识别完成，正文已更新",
        bad: false,
      });
      onIngested?.();
    } catch (e) {
      setOcr({ busy: false, msg: `识别未开始：${e instanceof ApiError ? e.message : String(e)}`, bad: true });
    }
  };

  /** 手机单栏时 .wb-main 是被视口框住的滚动容器：舞台高度取它下沿到自己上沿的差，缺省态即占满可用窗口。
   *  桌面/平板的堆叠版式仍按 CSS 的 vh 规则（stageH=0），行为与改动前一致。 */
  useEffect(() => {
    if (kind !== "image") return;
    const fit = () => {
      const el = stageRef.current;
      if (!el) return;
      const host = el.closest(".wb-main");
      const hostRect = host?.getBoundingClientRect();
      const bounded = !!hostRect && hostRect.bottom <= window.innerHeight + 1;
      const avail = bounded ? Math.floor(Math.min(hostRect.bottom, window.innerHeight) - el.getBoundingClientRect().top - 10) : 0;
      setStageH(avail >= 240 ? avail : 0);
    };
    fit();
    window.addEventListener("resize", fit);
    window.addEventListener("orientationchange", fit);
    return () => {
      window.removeEventListener("resize", fit);
      window.removeEventListener("orientationchange", fit);
    };
  }, [kind]);

  /** docx/pptx 都走「服务端转 HTML」：端点名即 kind，转换侧才知道要 mammoth 还是解 OOXML 包。 */
  useEffect(() => {
    if (kind !== "docx" && kind !== "pptx") return;
    setHtml("");
    setNotes([]);
    setError("");
    let live = true;
    api<{ html: string; messages?: string[] }>(`${base}/${kind}`)
      .then((r) => {
        if (!live) return;
        setHtml(r.html);
        setNotes(kind === "pptx" ? r.messages ?? [] : []);
      })
      .catch((e) => live && setError(e instanceof ApiError ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [kind, base]);

  useEffect(() => {
    if (kind !== "csv") return;
    setTable(null);
    setError("");
    let live = true;
    api<CsvTable>(`${base}/csv`)
      .then((r) => live && setTable(r))
      .catch((e) => live && setError(e instanceof ApiError ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [kind, base]);

  /** 默认视图按可用宽度铺满，高度随原图比例；工具栏里的百分比即宽度相对原图的缩放。 */
  const fitScale = () => {
    const el = stageRef.current;
    if (!el || !nat.w) return 1;
    return Math.max(0.05, el.clientWidth / nat.w);
  };
  const scale = zoom ?? fitScale();
  const zoomBy = (factor: number) => {
    setZoom(Math.min(8, Math.max(0.05, scale * factor)));
  };
  const resetZoom = () => {
    setZoom(null);
    setPan(false);
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  };
  const panActive = pan && zoom !== null;
  const onPanDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!panActive || !el) return;
    e.preventDefault();
    panDrag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer */
    }
  };
  const onPanMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = panDrag.current;
    const el = stageRef.current;
    if (!d || !el) return;
    el.scrollLeft = d.left - (e.clientX - d.x);
    el.scrollTop = d.top - (e.clientY - d.y);
  };
  const onPanUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    panDrag.current = null;
    try {
      stageRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
  };

  const toolbar = (
    <div className="preview-toolbar">
      <span className="preview-size">
        大小 {fmtBytes(size)}
        {kind === "csv" && table && (
          <span className="csv-meta">
            <b title={`CRLF ${table.lineEndings.crlf} · LF ${table.lineEndings.lf} · CR ${table.lineEndings.cr}`}>
              换行 {table.lineEndingLabel}
            </b>
            <b title="首个在引号外出现最多的字符">分隔符 {table.delimiterLabel}</b>
            <b>编码 {table.encoding}</b>
            <b>{table.columns} 列</b>
            <b>{table.returned < table.records ? `${table.returned} / ${table.records} 条` : `${table.records} 条`}</b>
          </span>
        )}
      </span>
      <span className="preview-actions">
        {kind === "image" && (
          <span className="zoom-controls">
            <button title="缩小" onClick={() => zoomBy(1 / 1.25)} disabled={!nat.w}>
              －
            </button>
            <span className="zoom-pct">{Math.round(scale * 100)}%</span>
            <button title="放大" onClick={() => zoomBy(1.25)} disabled={!nat.w}>
              ＋
            </button>
            <button className={zoom === null ? "on" : ""} onClick={resetZoom} disabled={!nat.w}>
              全图
            </button>
            <button
              className={pan ? "on" : ""}
              onClick={() => setPan((v) => !v)}
              disabled={!nat.w || zoom === null}
              title="放大后按住拖动查看"
            >
              漫游
            </button>
          </span>
        )}
        {canOcr && (kind === "pdf" || kind === "image") && (
          <button className="btn btn-sm" disabled={ocr.busy} onClick={() => void startOcr()} title="对这一页重跑一次文字识别，结果写进正文并可被检索">
            {ocr.busy ? "识别中…" : "识别文字"}
          </button>
        )}
        {ocr.msg && (
          <span className={`ocr-status ${ocr.bad ? "ocr-bad" : ""}`} title={ocr.msg}>
            {ocr.msg}
          </span>
        )}
        <a className="btn btn-ghost btn-sm" href={`${base}/download`}>
          下载
        </a>
      </span>
    </div>
  );

  const extract = recognized ? <ExtractPanel rec={recognized} /> : null;

  if (kind === "image") {
    return (
      <>
        {toolbar}
        {extract}
        <div
          className={`image-stage ${panActive ? "pan-on" : ""}`}
          ref={stageRef}
          style={stageH ? { height: stageH, maxHeight: "none" } : undefined}
          onPointerDown={onPanDown}
          onPointerMove={onPanMove}
          onPointerUp={onPanUp}
          onPointerCancel={onPanUp}
        >
          <img
            className="reader-image"
            src={`${base}/preview`}
            alt={filename}
            draggable={false}
            style={zoom ? { width: nat.w * zoom, maxWidth: "none", maxHeight: "none" } : undefined}
            onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          />
        </div>
      </>
    );
  }
  if (kind === "pdf") {
    const rawPage = anchor?.pageNo ?? anchor?.page_no;
    const pageNo = typeof rawPage === "number" && Number.isInteger(rawPage) && rawPage > 0 ? rawPage : null;
    return (
      <>
        {toolbar}
        {extract}
        <iframe className="reader-pdf" title={filename} src={`${base}/preview${pageNo ? `#page=${pageNo}` : ""}`} />
      </>
    );
  }
  if (kind === "audio") {
    return (
      <>
        {toolbar}
        {extract}
        <div className="audio-stage">
          <audio className="reader-audio" controls preload="metadata" src={`${base}/preview`}>
            你的浏览器不支持音频播放，请下载后本地打开。
          </audio>
        </div>
      </>
    );
  }
  if (kind === "csv") {
    return (
      <>
        {toolbar}
        {error ? (
          <div className="empty">{error}</div>
        ) : !table ? (
          <div className="empty">正在解析表格…</div>
        ) : table.records === 0 ? (
          <div className="empty">空表格</div>
        ) : (
          <>
            {table.messages.length > 0 && (
              <div className="csv-notes">
                {table.messages.map((m) => (
                  <div key={m}>{m}</div>
                ))}
              </div>
            )}
            <div className="csv-scroll">
              <table className="csv-table">
                <thead>
                  <tr>
                    <th className="csv-no">#</th>
                    {table.header.map((h, i) => (
                      <th key={i}>{h === "" ? <span className="csv-blank">（空列名）</span> : h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((r, i) => (
                    <tr key={i}>
                      <td className="csv-no">{i + 1}</td>
                      {table.header.map((_, c) => (
                        <td key={c}>{r[c] ?? ""}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </>
    );
  }
  return (
    <>
      {toolbar}
      {error ? (
        <div className="empty">{error}</div>
      ) : !html ? (
        <div className="empty">正在转换文档…</div>
      ) : (
        <>
          {notes.length > 0 && (
            <div className="csv-notes pptx-notes-list">
              {notes.map((m) => (
                <div key={m}>{m}</div>
              ))}
            </div>
          )}
          {/* docx 与 pptx 共用容器类：知识图谱证据定位按 .docx-preview 找正文根节点。 */}
          <div className="docx-preview reader-docx" dangerouslySetInnerHTML={{ __html: html }} />
        </>
      )}
    </>
  );
}