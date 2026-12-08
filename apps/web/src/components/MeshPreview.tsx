import { useEffect, useRef, useState } from "react";

/**
 * T3a 只做 three 自带 loader 的 mesh 类。STEP/IGES/IFC/3DM 要走 OCCT 或 web-ifc（7.4 MB wasm 起），
 * 属已拍板不做的 T3b——所以白名单里没有它们，这类文件直接落到「暂不支持」而不是把 wasm 带进包里。
 */
const MESH_EXT = new Set([
  "glb", "gltf", "obj", "stl", "ply", "fbx", "dae", "3ds", "3mf", "amf",
  "usd", "usda", "usdc", "usdz", "kmz", "pcd", "wrl", "vrml", "xyz", "vtk", "vtp",
]);

/** 三期拍板 3：> 100 MB 不取字节直接降级，> 64 MB 只报大小不解析（解析要整份进 ArrayBuffer）。 */
export const MESH_MAX_BYTES = 100 * 1024 * 1024;
export const MESH_PARSE_MAX_BYTES = 64 * 1024 * 1024;

/** 视口高度在 styles.css 里按阅读区撑满（与 PDF 预览同一口径），组件不再写死像素高。 */

export function meshExt(filename: string): string | null {
  const ext = /\.([a-z0-9]+)$/.exec(filename.toLowerCase())?.[1] ?? "";
  return MESH_EXT.has(ext) ? ext : null;
}

type Fallback = "oversize" | "huge" | "download" | "format" | "parse" | "engine";

const HINT: Record<Fallback, string> = {
  oversize: `模型超过 ${Math.round(MESH_MAX_BYTES / 1024 / 1024)} MB，不加载预览（可下载原文件）`,
  huge: `模型超过 ${Math.round(MESH_PARSE_MAX_BYTES / 1024 / 1024)} MB，只做头信息不解析（可下载原文件）`,
  download: "原文件取不到，无法预览",
  format: "模型头信息对不上扩展名，可能是被改名的文件",
  parse: "模型解析失败，可能是文件损坏或格式变体（可下载原文件）",
  engine: "此浏览器缺少 WebGL2，且该格式没有轻量预览（可下载原文件）",
};

/**
 * `.glb/.obj/.stl/…` 文件页的只读三维预览。
 *
 * 引擎在 `@file-viewer/renderer-3d` 里，走 vite 的代码分割而不是运行时拉 CDN；three r187 只支持
 * WebGL2，所以旧手机（只有 WebGL1）和引擎启动失败时降级到 `mesh2d.ts` 的 Canvas2D 轻量预览，
 * 而不是只剩一行「不支持」。
 */
export default function MeshPreview({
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
  const host = useRef<HTMLDivElement>(null);
  const redraw2d = useRef<(() => void) | null>(null);
  const [fallback, setFallback] = useState<Fallback | null>(null);
  const [mode, setMode] = useState<"webgl" | "canvas2d" | null>(null);

  useEffect(() => {
    const ext = meshExt(filename) ?? "glb";
    // size 是本站上传统计出来的，可以当门禁用；两道门都在取字节之前判，否则降级反而要先付下载。
    const declared = Number(size);
    if (Number.isFinite(declared) && declared > MESH_MAX_BYTES) {
      setFallback("oversize");
      return;
    }
    if (Number.isFinite(declared) && declared > MESH_PARSE_MAX_BYTES) {
      setFallback("huge");
      return;
    }
    setFallback(null);
    setMode(null);
    const ac = new AbortController();
    let alive = true;
    let teardown: (() => void) | null = null;
    let glCanvas: HTMLCanvasElement | null = null;
    let stage: Fallback = "download";

    (async () => {
      const r = await fetch(`/pages/${pageId}/objects/${objectId}/download`, {
        credentials: "include",
        signal: ac.signal,
      });
      if (!r.ok) throw new Error(String(r.status));
      const buf = await r.arrayBuffer();
      if (!alive) return;
      // glb 的魔数是免费的（前 4 字节），错了说明扩展名骗人，交给引擎只会白抛一次异常。
      if (ext === "glb" && new TextDecoder().decode(buf.slice(0, 4)) !== "glTF") {
        setFallback("format");
        return;
      }
      stage = "engine";
      const two = await import("./mesh2d");
      if (!alive || !host.current) return;
      const el = host.current;

      if (two.hasWebGL2()) {
        try {
          const { renderFileViewerModel } = await import("@file-viewer/renderer-3d");
          if (!alive) return;
          const instance = await renderFileViewerModel(buf, el, ext, {
            filename,
            signal: ac.signal,
            options: { locale: "zh-CN" },
          });
          if (!alive) {
            if ("unmount" in instance) await instance.unmount();
            return;
          }
          glCanvas = el.querySelector("canvas");
          teardown = () => {
            if ("unmount" in instance) void instance.unmount();
            else if ("$destroy" in instance) void instance.$destroy();
            else void instance.destroy();
          };
          setMode("webgl");
          return;
        } catch {
          // 有 WebGL2 也可能开不出上下文（上下文额度耗尽、驱动黑名单），一样退回 2D。
          if (!alive) return;
          el.textContent = "";
          glCanvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
          glCanvas = null;
        }
      }

      if (!two.MESH2D_EXTS.has(ext)) throw new Error(`no-2d:${ext}`);
      stage = "parse";
      const h2 = await two.renderMesh2D(buf, ext, el, { signal: ac.signal });
      if (!alive) {
        h2.unmount();
        return;
      }
      redraw2d.current = h2.redraw;
      teardown = h2.unmount;
      setMode("canvas2d");
    })().catch(() => {
      if (!alive) return;
      setMode(null);
      setFallback(stage);
    });

    return () => {
      alive = false;
      ac.abort();
      redraw2d.current = null;
      teardown?.();
      // dispose() 只回收资源对象，GL 上下文要等 canvas 被 GC 才释放；页面里连续开合几个模型就会撞上限。
      const gl = glCanvas?.getContext("webgl2") ?? glCanvas?.getContext("webgl");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, [pageId, objectId, filename, size]);

  // 引擎的主题钩子是 data-viewer-theme（本站用 data-theme），不接上就是深色页面配浅色舞台。
  const [viewerTheme, setViewerTheme] = useState<"light" | "dark">("light");
  useEffect(() => {
    const rootEl = document.documentElement;
    const sync = () => {
      setViewerTheme(rootEl.dataset.theme === "dark" ? "dark" : "light");
      redraw2d.current?.();
    };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(rootEl, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  return (
    <section
      className="mesh-preview"
      data-viewer-theme={viewerTheme}
      data-mesh-ready={mode ? "1" : "0"}
      data-mesh-mode={mode ?? "none"}
      data-mesh-fallback={fallback ?? "none"}
    >
      <div className="mesh-head">
        <b>{filename}</b>
        <span className="hint">
          {fallback
            ? HINT[fallback]
            : mode === "webgl"
              ? "本地 WebGL 渲染 · 拖拽旋转、滚轮缩放"
              : mode === "canvas2d"
                ? "轻量预览（本机不支持 WebGL2） · 拖动旋转、双指缩放"
                : "正在加载三维预览…"}
        </span>
      </div>
      {!fallback && <div ref={host} className="mesh-host" />}
      {fallback && (
        <div className="mesh-fallback">
          <a className="btn btn-sm" href={`/pages/${pageId}/objects/${objectId}/download`}>
            下载原文件
          </a>
        </div>
      )}
    </section>
  );
}
