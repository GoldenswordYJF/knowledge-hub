import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";

type GenerateResult = { svg: string; model: string; cloud: boolean };
type StoreResult = { objectId: string; url: string; bytes: number };

const EXAMPLES = [
  "画一个输入、处理、输出三段式流程图",
  "画一个客户端、服务端、数据库架构图",
  "画一个带箭头和反馈回路的数据流图",
];

export function AiDiagramPanel({
  pageId,
  pageTitle,
  revision,
  selectedText,
  onInsert,
  onClose,
}: {
  pageId: string;
  pageTitle: string;
  revision: number;
  selectedText: string;
  onInsert: (markdown: string) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [includeSelection, setIncludeSelection] = useState(!!selectedText);
  const [svg, setSvg] = useState("");
  const [previewUrl, setPreviewUrl] = useState("");
  const [model, setModel] = useState("");
  const [cloud, setCloud] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storing, setStoring] = useState(false);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const generate = async () => {
    const text = prompt.trim();
    if (!text || busy) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    setError("");
    try {
      const result = await api<GenerateResult>("/ai/document-diagram", {
        method: "POST",
        body: {
          pageId,
          prompt: text,
          revision,
          ...(includeSelection && selectedText ? { selectedText } : {}),
        },
        signal: ctrl.signal,
      });
      setSvg(result.svg);
      setPreviewUrl(URL.createObjectURL(new Blob([result.svg], { type: "image/svg+xml" })));
      setModel(result.model);
      setCloud(result.cloud);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setError(err instanceof ApiError ? `${err.code}：${err.message}` : String(err));
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  };

  const insert = async () => {
    if (!svg || busy) return;
    setBusy(true);
    setStoring(true);
    setError("");
    try {
      const result = await api<StoreResult>("/ai/document-diagram/object", {
        method: "POST",
        body: { pageId, revision, svg },
      });
      const alt = prompt.replace(/\s+/g, " ").trim().slice(0, 80).replace(/[\[\]\\]/g, "") || "AI 生成图示";
      onInsert(`![${alt}](${result.url})`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}：${err.message}` : String(err));
      setBusy(false);
      setStoring(false);
    }
  };

  return (
    <section className="ai-diagram-panel" aria-label="AI 绘图">
      <div className="ai-diagram-head">
        <div>
          <strong>AI 绘图</strong>
          <span>根据描述生成矢量图，确认后插入当前文档</span>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={onClose} disabled={storing}>关闭</button>
      </div>
      <div className="ai-diagram-context">
        <span className="badge badge-soft">{pageTitle}</span>
        {selectedText && (
          <label className="ai-diagram-check">
            <input type="checkbox" checked={includeSelection} onChange={(e) => setIncludeSelection(e.target.checked)} />
            参考选中内容（{selectedText.length} 字）
          </label>
        )}
      </div>
      <div className="ai-diagram-examples">
        {EXAMPLES.map((example) => (
          <button key={example} className="btn btn-sm" onClick={() => setPrompt(example)} disabled={busy}>{example}</button>
        ))}
      </div>
      <textarea
        className="ai-diagram-prompt"
        value={prompt}
        rows={3}
        maxLength={4000}
        placeholder="例如：画一个 Zynq-7000 与 FPGA、DDR、外设连接的框图，标注主要数据流向"
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void generate();
          }
        }}
      />
      <div className="ai-diagram-actions">
        <button className="btn btn-primary btn-sm" onClick={() => void generate()} disabled={busy || !prompt.trim()}>
          {busy && !svg ? <span className="spin" /> : svg ? "重新生成" : "生成图示"}
        </button>
        <span className="hint">Ctrl+Enter 生成</span>
      </div>
      {error && <div className="ai-diagram-error" role="alert">{error}</div>}
      {previewUrl && (
        <div className="ai-diagram-preview">
          <div className="ai-diagram-preview-head">
            <span>预览</span>
            <span className="hint">{model}{cloud ? " · 云端" : ""}</span>
          </div>
          <img src={previewUrl} alt="AI 生成图示预览" />
          <div className="ai-diagram-actions">
            <button className="btn btn-primary btn-sm" onClick={() => void insert()} disabled={busy}>
              {busy ? <span className="spin" /> : "插入文档"}
            </button>
            <span className="hint">插入后仍需点击“保存”</span>
          </div>
        </div>
      )}
    </section>
  );
}
