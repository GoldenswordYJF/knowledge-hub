import { useEffect, useRef, useState } from "react";

/** 自持的官方 UMD（`tools/viewer-assets.lock.json` 钉死 12.3.0，随构建拷进 dist，不走任何外链）。 */
const ENGINE_SRC = "/viewer-assets/mermaid/mermaid.min.js";

/** 门禁（三期拍板 3）：源码上限、渲染时限，超限与失败都降级成代码块，不阻塞阅读。 */
export const MERMAID_MAX_SOURCE_BYTES = 64 * 1024;
const RENDER_TIMEOUT_MS = 8_000;

type Fallback = "oversize" | "timeout" | "syntax" | "engine";

type MermaidGlobal = {
  initialize: (cfg: Record<string, unknown>) => void;
  render: (id: string, code: string) => Promise<{ svg: string }>;
};

let engine: Promise<MermaidGlobal> | null = null;

/** script 直引而非 import：整个引擎 5.5 MB 只在这段真的要画图时才落到页面上。 */
function loadEngine(): Promise<MermaidGlobal> {
  if (engine) return engine;
  engine = new Promise<MermaidGlobal>((resolve, reject) => {
    const existing = globalThis as { mermaid?: MermaidGlobal };
    if (existing.mermaid) return resolve(existing.mermaid);
    const tag = document.createElement("script");
    tag.src = ENGINE_SRC;
    tag.async = true;
    const timer = setTimeout(() => {
      tag.remove();
      engine = null;
      reject(new Error("engine timeout"));
    }, RENDER_TIMEOUT_MS);
    tag.onload = () => {
      clearTimeout(timer);
      const g = (globalThis as { mermaid?: MermaidGlobal }).mermaid;
      if (g) resolve(g);
      else {
        engine = null;
        reject(new Error("engine missing"));
      }
    };
    tag.onerror = () => {
      clearTimeout(timer);
      tag.remove();
      engine = null;
      reject(new Error("engine load failed"));
    };
    document.head.appendChild(tag);
  });
  return engine;
}

let seq = 0;

/**
 * 渲染后兜底清洗：正门是 `htmlLabels:false` + `secure`（实测两者齐了，注入串只会作为 `<text>` 文本出现，
 * foreignObject/`<img>` 一个都不建）。这里再剪一遍，是为了引擎升级或某类图绕过该开关时，
 * 「全离线」仍然成立——出站取资源和可点跳转的字节一律不留。
 */
const OFFLOADABLE = "script,iframe,object,embed,link,img,image,input,form,audio,video";
function scrubSvg(svg: string): string {
  const tpl = document.createElement("template");
  tpl.innerHTML = svg;
  const root = tpl.content;
  for (const el of root.querySelectorAll(OFFLOADABLE)) el.remove();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "xlink:href" || name === "src" || name === "href") {
        // 图形内部引用（#id）是绘图必需的，带协议或协议相对的都算出站。
        if (!attr.value.startsWith("#")) el.removeAttribute(attr.name);
      }
    }
  }
  for (const style of Array.from(root.querySelectorAll("style"))) {
    const css = style.textContent ?? "";
    if (/@import|url\(\s*['"]?(?:[a-z]+:)?\/\//i.test(css)) {
      style.textContent = css.replace(/@import[^;]*;?/gi, "").replace(/url\(\s*['"]?(?:[a-z]+:)?\/\/[^)]*\)/gi, "none");
    }
  }
  return tpl.innerHTML;
}

/** mermaid 要求 id 是合法 DOM 标识，且渲染期间会用它挂临时节点。 */
function nextId(): string {
  seq += 1;
  return `kh-mermaid-${seq}`;
}

function CodeBlock({ code, reason }: { code: string; reason?: Fallback }) {
  const hint =
    reason === "oversize" ? `源码超过 ${Math.round(MERMAID_MAX_SOURCE_BYTES / 1024)} KB，仅显示文本`
    : reason === "timeout" ? "渲染超时（8 秒），仅显示文本"
    : reason === "syntax" ? "语法错误，仅显示文本"
    : reason === "engine" ? "绘图引擎不可用，仅显示文本"
    : null;
  return (
    <div className="mermaid-fallback" data-mermaid-fallback={reason ?? "pending"}>
      {hint && <p className="mermaid-hint">{hint}</p>}
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * 一处渲染器同时服务「正文 ```mermaid 围栏」与「`.mmd` 文件页」。
 * `securityLevel:'strict'` 挡脚本执行，`htmlLabels:false` + `secure` 挡 HTML 标签出站，`scrubSvg` 兜底。
 */
export default function MermaidDiagram({ code }: { code: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState<Fallback | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (new TextEncoder().encode(code).length > MERMAID_MAX_SOURCE_BYTES) {
      setFailed("oversize");
      return;
    }
    let alive = true;
    let timer: number | undefined;
    setSvg(null);
    setFailed(null);
    loadEngine()
      .then((m) => {
        if (!alive) return null;
        m.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          // 12.3.0 读的是全局 htmlLabels（`flowchart.htmlLabels` 已废弃且不再生效）：
          // 关掉后标签走 SVG <text> 转义，foreignObject 里的 <img>/<iframe> 根本不会建出来，
          // 也就不存在 mermaid 量宽时把 HTML 插进文档而触发外链请求的路径。
          htmlLabels: false,
          // 文档自带的 %%{init}%% 能覆盖除这里之外的配置项，所以 htmlLabels 必须一起钉住。
          secure: ["securityLevel", "startOnLoad", "maxTextSize", "htmlLabels"],
          theme: document.documentElement.dataset.theme === "dark" ? "dark" : "default",
        });
        timer = window.setTimeout(() => {
          if (alive) setFailed("timeout");
        }, RENDER_TIMEOUT_MS);
        return m.render(nextId(), code);
      })
      .then((out) => {
        if (!alive || !out) return;
        clearTimeout(timer);
        setSvg(scrubSvg(out.svg));
      })
      .catch((e: Error) => {
        if (!alive) return;
        clearTimeout(timer);
        setFailed(e.message.startsWith("engine") ? "engine" : "syntax");
      });
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [code]);

  // 引擎产物只进这只盒子，且已经 scrubSvg 剪掉出站字节，React 侧不再碰原始字符串。
  if (failed || svg === null) return <CodeBlock code={code} reason={failed ?? undefined} />;
  return (
    <div className="mermaid-box" data-mermaid-rendered="1" ref={box}>
      <div dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  );
}
