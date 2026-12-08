import { useEffect, useRef, useState } from "react";

/** 官方 viewer.diagrams.net 自持子集：`tools/build-drawio-subset.mjs` 产出、`tools/viewer-assets.lock.json` 钉 sha256，页面内不引任何外链。 */
const VIEWER_SRC =
  "/viewer-assets/drawio/index.html?embed=1&proto=json&offline=1&chrome=0&sidebar=0&toolbar=0&gdocs=0&formats=pdf,png,jpg,svg&lang=zh";

/** 三期拍板 3：drawio 超 16 MB 只留下方抽取正文，不起帧。 */
export const DRAWIO_MAX_BYTES = 16 * 1024 * 1024;

/**
 * 「随帧启动就能画」的形状名清单（733 条，实测 4 KB gz）：由 `tools/build-drawio-subset.mjs`
 * 从自持的 `js/shapes-14-6-5.min.js` 字节里派生并钉进资产清单。图里只用到这些时，不必再拉
 * `js/stencils.min.js`（3.91 MB raw / 2.82 MB gz 的 202 套外部形状包）；清单取不到时按需要处理。
 */
const EAGER_SHAPES_URL = "/viewer-assets/drawio/kh-eager-shapes.json";
let eagerShapes: Promise<Set<string>> | null = null;
function loadEagerShapes(): Promise<Set<string>> {
  eagerShapes ??= fetch(EAGER_SHAPES_URL)
    .then((r) => (r.ok ? r.json() : []))
    .then((a: unknown) => new Set(Array.isArray(a) ? (a as string[]) : []))
    .catch(() => new Set<string>());
  return eagerShapes;
}

/** 官方存储的压缩页是 encodeURIComponent → deflateRaw → base64；判定形状命名空间要先还原。 */
async function inflateDiagram(b64: string): Promise<string | null> {
  try {
    const bin = atob(b64.replace(/\s+/g, ""));
    const raw = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return decodeURIComponent(new TextDecoder().decode(await new Response(stream).arrayBuffer()));
  } catch {
    return null;
  }
}

/** 引用了清单之外的 `mxgraph.*` 形状才需要外部形状包；解不开压缩页时按需要处理（宁多不要少画）。 */
export async function needsExternalStencils(xml: string): Promise<boolean> {
  const pages = [...xml.matchAll(/<diagram\b[^>]*compressed="true"[^>]*>([\s\S]*?)<\/diagram>/gi)];
  let text = xml;
  for (const p of pages) {
    const one = await inflateDiagram(p[1] ?? "");
    if (one === null) return true;
    text += `\n${one}`;
  }
  const refs = [...text.matchAll(/mxgraph\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+/g)].map((m) => m[0]);
  if (refs.length === 0) return false;
  const eager = await loadEagerShapes();
  return refs.some((r) => !eager.has(r));
}

/** 帧内引擎要 boot 12 MB 的 app.min.js（bootstrap→PreConfig→app→PostConfig 串行），给足余量；超时会露出空白帧。 */
const BOOT_TIMEOUT_MS = 20_000;

type Fallback = "oversize" | "download" | "format" | "engine";

const HINT: Record<Fallback, string> = {
  oversize: `图形超过 ${Math.round(DRAWIO_MAX_BYTES / 1024 / 1024)} MB，只显示抽取文字（可下载原文件）`,
  download: "原文件取不到，只显示抽取文字",
  format: "文件里没有 mxGraph 图形，只显示抽取文字",
  engine: "绘图引擎未能启动，只显示抽取文字",
};

/**
 * `.drawio` 文件页的只读预览。
 *
 * 三条来自 spike 的硬约束：字节必须走 `/download` 取回后再喂（对象键内容寻址、跨页共享，
 * 同源导航等于把用户内容当页面跑）；帧只给 `allow-scripts`（opaque origin，父页读不到帧内 DOM，
 * 也就拿不到本站 cookie）；xml 通过 `postMessage` 传，不能拼进 URL。
 */
export default function DrawioPreview({
  pageId,
  objectId,
  filename,
  size,
}: {
  pageId: string;
  objectId: string;
  filename: string;
  size?: number | string;
}) {
  const [fallback, setFallback] = useState<Fallback | null>(null);
  const [xml, setXml] = useState<string | null>(null);
  const [stencils, setStencils] = useState<boolean | null>(null);
  const [fed, setFed] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const booted = useRef(false);

  useEffect(() => {
    const bytes = typeof size === "number" ? size : Number(size);
    if (Number.isFinite(bytes) && bytes > DRAWIO_MAX_BYTES) {
      setFallback("oversize");
      return;
    }
    let alive = true;
    setFallback(null);
    setXml(null);
    setStencils(null);
    setFed(false);
    fetch(`/pages/${pageId}/objects/${objectId}/download`, { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        return new Uint8Array(await r.arrayBuffer());
      })
      .then(async (u8) => {
        if (!alive) return;
        if (u8.byteLength > DRAWIO_MAX_BYTES) {
          setFallback("oversize");
          return;
        }
        const text = new TextDecoder("utf-8").decode(u8);
        // 压缩存储的单页/多页 mxfile 都由 viewer 自己解压，这里只判「是不是 mxGraph 包」。
        if (!/<(mxfile|mxGraphModel)\b/i.test(text)) {
          setFallback("format");
          return;
        }
        // 命名空间判定要在起帧前完成：它决定 iframe 的 URL，帧中途换源等于重新 boot 一遍 12 MB 引擎。
        const need = await needsExternalStencils(text);
        if (!alive) return;
        setStencils(need);
        setXml(text);
      })
      .catch(() => alive && setFallback("download"));
    return () => {
      alive = false;
    };
  }, [pageId, objectId, size]);

  useEffect(() => {
    if (xml === null) return;
    const onMessage = (ev: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || ev.source !== win || typeof ev.data !== "string") return;
      let msg: unknown;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if ((msg as { event?: string }).event !== "init") return;
      booted.current = true;
      win.postMessage(JSON.stringify({ action: "load", xml, fit: 1, noSaveBtn: 1 }), "*");
      setFed(true);
    };
    window.addEventListener("message", onMessage);
    // 带外部形状包时串行多拉 3.9 MB，boot 超时按档位放宽。
    const timer = window.setTimeout(() => {
      if (!booted.current) setFallback("engine");
    }, stencils ? BOOT_TIMEOUT_MS + 25_000 : BOOT_TIMEOUT_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
    };
  }, [xml, stencils]);

  return (
    <section className="drawio-preview" data-drawio-fed={fed ? "1" : "0"} data-drawio-fallback={fallback ?? "none"}>
      <div className="drawio-head">
        <b>{filename}</b>
        <span className="hint">
          {fallback
            ? HINT[fallback]
            : fed
              ? "离线 viewer 渲染 · 只读"
              : stencils === null
                ? "正在读取原文件…"
                : stencils
                  ? "正在启动离线绘图引擎（含外部形状库）…"
                  : "正在启动离线绘图引擎…"}
        </span>
      </div>
      {!fallback && stencils !== null && (
        <iframe
          ref={frame}
          className="drawio-frame"
          title={filename}
          sandbox="allow-scripts"
          src={`${VIEWER_SRC}${stencils ? "&khStencils=1" : ""}`}
        />
      )}
    </section>
  );
}
