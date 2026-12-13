import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  anchorLabel,
  api,
  ApiError,
  fmtTime,
  streamAi,
  type Citation,
  type ListEnvelope,
  type Space,
  type SearchItem,
  type Job,
} from "./api";
import { useAuth } from "./auth";
import { CrawlWhitelistDialog, crawlErrorMessage, crawlHosts, type CrawlRejection } from "./components/CrawlWhitelistDialog";
import { UploadIcon } from "./components/Icons";
import { Highlight } from "./components/Highlight";
import { Markdown } from "./components/Markdown";
import { TopBar } from "./components/TopBar";
import { useViewport } from "./viewport";

type Msg = {
  id: number;
  role: "user" | "assistant";
  text: string;
  citations?: Citation[];
  noAnswer?: boolean;
  error?: boolean;
  model?: string;
  cloud?: boolean;
  verified?: boolean;
  degraded?: string;
  /** 模型判「无答案」时的兜底：按原问句召回的文件清单（手机没有「找文件」入口）。 */
  related?: SearchItem[];
};

type SessionRow = { id: string; title: string; updatedAt: string; messageCount: number; pageId: string | null };
type ClipResult = {
  items: Array<{ pageId: string; jobId: string; title: string; url: string }>;
  rejected: CrawlRejection[];
};

const DEGRADED_TEXT: Record<string, string> = {
  model_unavailable: "模型不可用，已降级为知识库检索",
  empty_answer: "模型未产出正文，已降级为知识库检索",
};
type PendingClip = { spaceId: string; url: string };

const NO_ANSWER = "知识库中未找到相关内容";

export function Simple() {
  const { me } = useAuth();
  const nav = useNavigate();
  const mobile = useViewport() === "mobile";
  const [modePref, setModePref] = useState<"ask" | "find">("ask");
  // 手机上不做「找文件」专门入口：提问即检索，引用卡片就是命中的文件。
  const mode = mobile ? "ask" : modePref;
  const setMode = setModePref;
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [model, setModel] = useState<string>();
  const [cloud, setCloud] = useState(false);
  const [results, setResults] = useState<SearchItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [dropActive, setDropActive] = useState(false);
  const [uploadSpace, setUploadSpace] = useState("");
  const [uploadStatus, setUploadStatus] = useState("");
  const [pendingClip, setPendingClip] = useState<PendingClip | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  /** 当前把第一行钉在窗口顶部的那条回答；用户手动滚过就交还滚动权。 */
  const pinnedMsgRef = useRef<number | null>(null);
  const manualScrollRef = useRef(false);

  const editableSpaces: Space[] = useMemo(
    () => (me?.spaces ?? []).filter((s) => s.myRole === "admin" || s.myRole === "editor"),
    [me],
  );

  useEffect(() => {
    setUploadSpace((cur) => cur || editableSpaces[0]?.id || "");
  }, [editableSpaces]);

  useEffect(() => {
    api<{ items: SessionRow[] }>("/ai/sessions")
      .then((r) => setSessions(r.items.slice(0, 6)))
      .catch(() => undefined);
  }, []);

  // 滚动策略：新回答出现时把它的**第一行钉到窗口顶部**，流式追加期间保持这个位置。
  // 旧写法是一路滚到底，长回答生成时开头被顶出屏幕，用户问完还得往上翻找答案（2026-11-30 手机实测）。
  // 用户自己滚过（滚轮/触摸/键盘）就交还滚动权，本轮不再干预；下一条回答重新钉。
  // 监听挂在 window 上：手机整页滚动时滚动容器不是 .chat-list，事件只冒泡到 document/window。
  useEffect(() => {
    const onManual = () => {
      manualScrollRef.current = true;
    };
    window.addEventListener("wheel", onManual, { passive: true });
    window.addEventListener("touchmove", onManual, { passive: true });
    window.addEventListener("keydown", onManual);
    return () => {
      window.removeEventListener("wheel", onManual);
      window.removeEventListener("touchmove", onManual);
      window.removeEventListener("keydown", onManual);
    };
  }, []);

  useEffect(() => {
    const last = [...messages].reverse().find((m) => m.role === "assistant");
    if (!last) return;
    if (pinnedMsgRef.current !== last.id) {
      pinnedMsgRef.current = last.id;
      manualScrollRef.current = false;
    }
    if (manualScrollRef.current) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-mid="${last.id}"]`);
    // scrollIntoView 让浏览器自己找滚动祖先（手机整页滚动、桌面在容器里），
    // 顶部留白由 .msg 的 scroll-margin-top 负责，避免第一行被 sticky 顶栏压住。
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [messages]);

  const send = async () => {
    const question = input.trim();
    if (!question || busy) return;
    setError("");
    setInput("");
    if (mode === "find") {
      await runSearch(question);
      return;
    }
    const uid = Date.now();
    const aid = uid + 1;
    setMessages((prev) => [
      ...prev,
      { id: uid, role: "user", text: question },
      { id: aid, role: "assistant", text: "" },
    ]);
    setBusy(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let answerText = "";
    let citations: Citation[] = [];
    try {
      await streamAi(
        "/ai/chat",
        { message: question, ...(sessionId ? { sessionId } : {}) },
        {
          onMeta: (meta) => {
            if (typeof meta.sessionId === "string") setSessionId(meta.sessionId);
            if (typeof meta.model === "string") {
              setModel(meta.model);
              setCloud(meta.cloud === true);
              setMessages((prev) =>
                prev.map((m) => (m.id === aid ? { ...m, model: meta.model as string, cloud: meta.cloud === true } : m)),
              );
            }
            if (meta.noAnswer) {
              setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, noAnswer: true } : m)));
            }
          },
          onDelta: (text) => {
            answerText += text;
            setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, text: m.text + text } : m)));
          },
          onCitations: (items) => {
            citations = items;
            setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, citations: items } : m)));
          },
          onDone: (info) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === aid
                  ? { ...m, verified: info.verified, degraded: info.degraded }
                  : m,
              ),
            ),
          onError: (err) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === aid ? { ...m, text: m.text || err.message, error: true } : m)),
            ),
        },
        ctrl.signal,
      );
      // 模型拒答（未找到相关内容）时仍按原问句召回文件：手机没有「找文件」入口，否则整屏空白。
      if (!ctrl.signal.aborted && answerText.includes(NO_ANSWER) && citations.length === 0) {
        const hits = await api<{ items: SearchItem[] }>(
          `/search?q=${encodeURIComponent(question)}&limit=5`,
        ).catch(() => null);
        if (hits?.items.length) {
          setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, related: hits.items } : m)));
        }
      }
      api<{ items: SessionRow[] }>("/ai/sessions")
        .then((r) => setSessions(r.items.slice(0, 6)))
        .catch(() => undefined);
    } catch (err) {
      const message = err instanceof ApiError ? `${err.code}：${err.message}` : String(err);
      setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, text: message, error: true } : m)));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const runSearch = async (q: string) => {
    setSearching(true);
    setMode("find");
    setError("");
    try {
      const r = await api<{ items: SearchItem[] }>(`/search?q=${encodeURIComponent(q)}&limit=10`);
      setResults(r.items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  const loadSession = async (s: SessionRow) => {
    if (busy) return;
    setMode("ask");
    setResults(null);
    try {
      type Msg = {
        id: string;
        role: string;
        content: string;
        citations: Array<Citation & { hidden?: boolean }>;
      };
      type MessagesPage = { session: { id: string; pageId: string | null } } & ListEnvelope<Msg>;
      let session: { id: string; pageId: string | null } | null = null;
      const all: Msg[] = [];
      let cursor: string | null = null;
      do {
        const r: MessagesPage = await api<MessagesPage>(
          `/ai/sessions/${s.id}/messages?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        session = r.session;
        all.push(...r.items);
        cursor = r.hasMore ? r.nextCursor : null;
      } while (cursor);
      setSessionId(session!.id);
      setMessages(
        all.map((m, i) => ({
          id: i,
          role: m.role === "user" ? "user" : "assistant",
          text: m.content,
          citations: m.citations.filter((c) => !c.hidden && c.chunkId) as Citation[],
        })),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  };

  const upload = async (file: File, description?: string) => {
    if (!uploadSpace) {
      setError("没有可写的空间，请先联系管理员授权");
      return;
    }
    setUploadStatus(`上传中：${file.name}`);
    const fd = new FormData();
    fd.append("file", file);
    fd.append("spaceId", uploadSpace);
    if (description) fd.append("description", description);
    try {
      const r = await api<{ pageId: string; jobId: string; parsed: boolean }>("/uploads", {
        method: "POST",
        body: fd,
      });
      setUploadStatus(r.parsed ? "已解析，正在索引…" : "已上传，等待解析…");
      pollJob(r.jobId, r.pageId, file.name);
    } catch (err) {
      if (err instanceof ApiError && err.message.includes("description") && !description) {
        const desc = window.prompt(`「${file.name}」暂不支持自动解析，请用一句话描述内容：`);
        if (desc?.trim()) return upload(file, desc.trim());
      }
      setUploadStatus("");
      setError(err instanceof ApiError ? err.message : String(err));
    }
  };

  const submitClip = async (spaceId: string, url: string) =>
    api<ClipResult>("/clips", { method: "POST", body: { spaceId, url } });

  const applyClipResult = (result: ClipResult, spaceId: string, retry: boolean) => {
    const blocked = result.rejected.find((item) => item.code === "CRAWL_HOST_NOT_ALLOWED");
    if (blocked) {
      const hosts = crawlHosts([blocked.url]);
      if (retry) throw new Error(`域名仍未通过白名单校验：${hosts.join("、")}`);
      setPendingClip({ spaceId, url: blocked.url });
      setError(blocked.message);
      return;
    }
    setPendingClip(null);
    const item = result.items[0];
    if (!item) {
      setError(result.rejected[0]?.message ?? "抓取被拒绝");
      return;
    }
    setError("");
    setUploadStatus(`《${item.title}》已加入抓取队列…`);
    pollJob(item.jobId, item.pageId, item.title);
  };

  const clip = async () => {
    if (!uploadSpace) {
      setError("没有可写的空间，请先联系管理员授权");
      return;
    }
    const url = window.prompt("粘贴网页链接（http/https）");
    if (!url?.trim()) return;
    setError("");
    try {
      applyClipResult(await submitClip(uploadSpace, url.trim()), uploadSpace, false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400 && err.message.includes("白名单为空")) {
        if (crawlHosts([url]).length) {
          setPendingClip({ spaceId: uploadSpace, url: url.trim() });
          setError("抓取白名单为空，是否加入白名单？");
          return;
        }
      }
      setError(crawlErrorMessage(err));
    }
  };

  const retryWhitelistedClip = async () => {
    if (!pendingClip) return;
    applyClipResult(await submitClip(pendingClip.spaceId, pendingClip.url), pendingClip.spaceId, true);
  };

  const pollJob = (jobId: string, pageId: string, name: string) => {
    let tries = 0;
    const timer = window.setInterval(async () => {
      tries += 1;
      try {
        const job = await api<Job>(`/jobs/${jobId}`);
        if (job.status === "ready") {
          window.clearInterval(timer);
          setUploadStatus(`《${name}》索引完成`);
          setMessages((prev) => [
            ...prev,
            { id: Date.now(), role: "assistant", text: `已入库《${name}》，可以继续提问或打开原文。` },
          ]);
        } else if (job.status === "failed") {
          window.clearInterval(timer);
          setUploadStatus("");
          setError(`索引失败：${job.errorMessage ?? job.errorCode ?? "未知原因"}`);
        } else {
          setUploadStatus(`《${name}》：${job.status}…`);
        }
      } catch {
        /* keep polling */
      }
      if (tries > 60) {
        window.clearInterval(timer);
        setUploadStatus("");
      }
    }, 2000);
    void pageId;
  };

  return (
    <div
      className="simple-page"
      onDragOver={(e) => {
        e.preventDefault();
        if (editableSpaces.length) setDropActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDropActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDropActive(false);
        const file = e.dataTransfer.files[0];
        if (file) void upload(file);
      }}
    >
      {dropActive && <div className="overlay-drop">松开上传到知识库</div>}
      <TopBar
        mode="simple"
        right={
          mobile ? undefined : (
            <div className="segmented" title="切换问答或找文件">
              <button className={mode === "ask" ? "on" : ""} onClick={() => setMode("ask")}>
                问答
              </button>
              <button className={mode === "find" ? "on" : ""} onClick={() => setMode("find")}>
                找文件
              </button>
            </div>
          )
        }
      />
      <div className="simple-window">
        <div className="simple-head">
          <h1>{mode === "ask" ? "直接问知识库" : "按内容找文件"}</h1>
          <span className="hint">范围：全部可见空间</span>
          {model && <span className="badge badge-soft">{model}{cloud ? " · 云端" : ""}</span>}
          {sessionId && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setSessionId(undefined);
                setMessages([]);
                setResults(null);
              }}
            >
              新对话
            </button>
          )}
          {editableSpaces.length > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={() => void clip()} title="粘贴链接，抓取网页正文入库">
              剪藏网页
            </button>
          )}
        </div>

        {mode === "ask" ? (
          <div className="chat-list" ref={listRef}>
            {messages.length === 0 && (
              <div className="welcome">
                <h2>你好，{me?.user.name ?? "朋友"}。</h2>
                {mobile ? (
                  <p>可以直接提问，也可以让我找文件；结果里点引用就能打开原文。</p>
                ) : (
                  <p>可以直接提问，也可以把文件拖进窗口。</p>
                )}
                {sessions.length > 0 && (
                  <div className="quick-actions">
                    {sessions.map((s) => (
                      <button key={s.id} className="chip" onClick={() => void loadSession(s)} title={`${s.messageCount} 条消息`}>
                        {s.title || "未命名对话"}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {messages.map((m) => (
              <div key={m.id} data-mid={m.id} className={`msg ${m.role === "user" ? "msg-user" : "msg-assistant"}`}>
                <div className="bubble" style={m.error ? { color: "#b42318" } : undefined}>
                  {m.role === "assistant" ? (m.text ? <Markdown text={m.text} streaming={busy && m.id === messages[messages.length - 1]?.id} /> : "…") : m.text}
                </div>
                {m.role === "assistant" && (m.citations?.length ?? 0) > 0 && (
                  <div className="cite-list">
                    {m.citations!.map((c, i) => (
                      <div
                        key={c.chunkId}
                        className="cite-card"
                        role={c.pageId ? "button" : undefined}
                        style={c.pageId ? { cursor: "pointer" } : undefined}
                        onClick={() => c.pageId && nav(`/pages/${c.pageId}`)}
                      >
                        <span className="idx">c{i + 1}</span>
                        <div className="body">
                          <div className="t">{c.title}</div>
                          <div className="s">
                            {anchorLabel(c.anchor)} · {c.snippet}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {m.role === "assistant" && (m.related?.length ?? 0) > 0 && (
                  <>
                    <div className="hint" style={{ marginTop: 6 }}>
                      没有能直接作答的段落，以下文件命中了关键词：
                    </div>
                    <div className="cite-list">
                      {m.related!.map((r) => (
                        <div
                          key={r.pageId}
                          className="cite-card"
                          role="button"
                          style={{ cursor: "pointer" }}
                          onClick={() => nav(`/pages/${r.pageId}`)}
                        >
                          <span className="idx">文件</span>
                          <div className="body">
                            <div className="t">{r.title}</div>
                            <div className="s"><Highlight text={r.snippet} /></div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
                {m.role === "assistant" && (m.model || m.degraded) && (
                  <div className="msg-meta">
                    {m.model}
                    {m.cloud ? " · 云端模型" : ""}
                    {m.verified && !m.degraded ? " · 引用已校验" : ""}
                    {m.noAnswer ? " · 未命中资料" : ""}
                    {m.degraded && <span className="notice-degraded">{DEGRADED_TEXT[m.degraded] ?? "已降级为知识库检索"}</span>}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className="search-results">
            {searching && <div className="empty">检索中…</div>}
            {!searching && results?.length === 0 && <div className="empty">没有找到相关内容。</div>}
            {results?.map((r) => (
              <div key={r.pageId} className="card result-card" onClick={() => nav(`/pages/${r.pageId}`)}>
                <div className="result-title">
                  {r.title}
                  <span className="badge">{r.type}</span>
                  <span className="hint">{fmtTime(r.updatedAt)}</span>
                </div>
                <div className="result-snippet"><Highlight text={r.snippet} /></div>
              </div>
            ))}
          </div>
        )}

        {error && <div className="error" style={{ marginBottom: 12 }}>{error}</div>}
        {uploadStatus && <div className="upload-status">{uploadStatus}</div>}
        {editableSpaces.length > 1 && (
          <div className="upload-status">
            上传到
            <select className="input" value={uploadSpace} onChange={(e) => setUploadSpace(e.target.value)}>
              {editableSpaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="composer">
          {mobile && editableSpaces.length > 0 && (
            <label className="btn btn-sm icon-btn" title="上传文件到知识库" aria-label="上传文件">
              <UploadIcon size={16} />
              <input
                type="file"
                aria-label="上传文件"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void upload(file);
                  e.target.value = "";
                }}
              />
            </label>
          )}
          <textarea
            value={input}
            placeholder={mobile ? "问知识库，或直接说要找的文件…" : mode === "ask" ? "输入问题，或拖入文件…" : "输入关键词或一句话…"}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
          />
          <button className="btn btn-primary" onClick={() => void send()} disabled={busy || !input.trim()}>
            {busy ? <span className="spin" /> : mode === "ask" ? "发送" : "搜索"}
          </button>
        </div>
      </div>
      {pendingClip && (
        <CrawlWhitelistDialog
          urls={[pendingClip.url]}
          canManage={me?.user.isSystemAdmin === true}
          onCancel={() => setPendingClip(null)}
          onConfirmed={retryWhitelistedClip}
        />
      )}
    </div>
  );
}