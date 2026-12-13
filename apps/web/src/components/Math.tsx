import { useEffect, useState } from "react";

type Katex = {
  renderToString: (tex: string, options: Record<string, unknown>) => string;
};

/** KaTeX 与字体只在真出现公式时才落进页面：主包与普通回答不带公式引擎。 */
let engine: Promise<Katex> | null = null;
function loadKatex(): Promise<Katex> {
  if (!engine) {
    engine = Promise.all([import("katex"), import("katex/dist/katex.min.css")])
      .then(([mod]) => (mod as { default?: Katex }).default ?? (mod as unknown as Katex))
      .catch((err: unknown) => {
        engine = null;
        throw err;
      });
  }
  return engine;
}

/**
 * 公式渲染（与安卓阅读页同为 KaTeX）。`trust` 默认关闭，`throwOnError:false`
 * 让坏公式原样显示而不是整段报错；引擎未就绪或失败时回落原始 TeX 文本。
 */
export function MathTex({ tex, display }: { tex: string; display: boolean }) {
  const [html, setHtml] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setHtml(null);
    loadKatex()
      .then((katex) => {
        if (!alive) return;
        setHtml(
          katex.renderToString(tex, {
            displayMode: display,
            throwOnError: false,
            strict: "ignore",
          }),
        );
      })
      .catch(() => {
        if (alive) setHtml(null);
      });
    return () => {
      alive = false;
    };
  }, [tex, display]);

  if (html === null) {
    return display
      ? <div className="md-math-block"><pre className="math-fallback">{tex}</pre></div>
      : <code className="math-fallback">{tex}</code>;
  }
  return display
    ? <div className="md-math-block" dangerouslySetInnerHTML={{ __html: html }} />
    : <span className="md-math-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}
