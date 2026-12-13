import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  anchorLabel,
  api,
  ApiError,
  fmtBytes,
  fmtTime,
  streamAi,
  type Citation,
  type Job,
  type ListEnvelope,
  type PageDetail,
  type PageNode,
  type RelatedItem,
  type SearchItem,
} from "./api";
import { useAuth } from "./auth";
import { CATEGORIES, categoryOf, fileExt } from "./categories";
import { CrawlWhitelistDialog, crawlErrorMessage, crawlHosts, type CrawlRejection } from "./components/CrawlWhitelistDialog";
import { AiDiagramPanel } from "./components/AiDiagramPanel";
import { ClipHtml } from "./components/ClipHtml";
import DrawioPreview from "./components/DrawioPreview";
import MeshPreview, { meshExt } from "./components/MeshPreview";
import { ChatIcon, CloseIcon, DeskIcon, GlobeIcon, ListIcon, UploadIcon } from "./components/Icons";
import { ObjectPreview, manualOcrSupported, parsedText, previewKind, recognizedText } from "./components/ObjectPreview";
import { Highlight } from "./components/Highlight";
import { Markdown, MermaidSource } from "./components/Markdown";
import { TopBar } from "./components/TopBar";
import { useViewport } from "./viewport";
import { chunkMarkdown } from "../../../packages/shared/src/index";
import { markdownEvidenceSelection, readEvidenceTarget } from "./KnowledgeGraph.utils";

type CrawlBatchResult = {
  items: Array<{ pageId: string; jobId: string; title: string; url: string }>;
  rejected: CrawlRejection[];
};
type PendingCrawl = { spaceId: string; urls: string[] };

const DEGRADED_TEXT: Record<string, string> = {
  model_unavailable: "模型不可用，已降级为知识库检索",
  empty_answer: "模型未产出正文，已降级为知识库检索",
};

/** 在渲染正文中按规范化空白匹配片段；Range 不改 DOM，不会干扰 React 页面导航。 */
function findEvidenceRange(root: HTMLElement, quote: string, occurrence = 0): Range | null {
  const wanted = quote.replace(/\s+/g, " ").trim();
  if (wanted.length < 2) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number; offsets: number[] }> = [];
  const blockSelector = "p,h1,h2,h3,h4,li,td,th,pre,blockquote";
  let text = "";
  let previousBlock: Element | null = null;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    const block = node.parentElement?.closest(blockSelector) ?? null;
    if (text && block !== previousBlock) text += " ";
    previousBlock = block;
    const raw = node.textContent ?? "";
    let normalized = "";
    const offsets: number[] = [];
    for (let i = 0; i < raw.length; i++) {
      if (/\s/.test(raw[i]!)) {
        if (normalized && !normalized.endsWith(" ")) { normalized += " "; offsets.push(i); }
      } else {
        normalized += raw[i];
        offsets.push(i);
      }
    }
    if (!normalized) continue;
    segments.push({ node, start: text.length, end: text.length + normalized.length, offsets });
    text += normalized;
  }
  let found = -1;
  let from = 0;
  for (let index = 0; index <= occurrence; index += 1) {
    found = text.indexOf(wanted, from);
    if (found < 0) return null;
    from = found + wanted.length;
  }
  const start = segments.find((segment) => found >= segment.start && found < segment.end);
  const last = found + wanted.length - 1;
  const end = segments.find((segment) => last >= segment.start && last < segment.end);
  if (!start || !end) return null;
  const range = document.createRange();
  range.setStart(start.node, start.offsets[found - start.start]!);
  range.setEnd(end.node, end.offsets[last - end.start]! + 1);
  return range;
}

export function Workbench() {
  const { me } = useAuth();
  const { pageId } = useParams<{ pageId: string }>();
  const location = useLocation();
  const nav = useNavigate();
  const [spaceId, setSpaceId] = useState("");
  const [loadedPage, setLoadedPage] = useState<PageDetail | null>(null);
  const [related, setRelated] = useState<RelatedItem[]>([]);
  const [pageNonce, setPageNonce] = useState(0);
  const [pageError, setPageError] = useState("");
  const [evidenceStale, setEvidenceStale] = useState(false);
  const evidenceTarget = useMemo(() => readEvidenceTarget(location.search), [location.search]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchItem[] | null>(null);
  /** 搜索结果放 URL（/search?q=）：点结果进文档后按浏览器后退能回到同一批结果。 */
  const searchQ = location.pathname === "/search" ? (new URLSearchParams(location.search).get("q") ?? "").trim() : "";
  const [treeVersion, setTreeVersion] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [diagramOpen, setDiagramOpen] = useState(false);
  const [diagramSelection, setDiagramSelection] = useState("");
  const [diagramRange, setDiagramRange] = useState<{ start: number; end: number } | null>(null);
  const [toast, setToast] = useState("");
  const [pendingCrawl, setPendingCrawl] = useState<PendingCrawl | null>(null);
  const [upStatus, setUpStatus] = useState("");
  const [sideOpen, setSideOpen] = useState(() => localStorage.getItem("kh.sideOpen") !== "0");
  const [treeOpen, setTreeOpen] = useState(() => localStorage.getItem("kh.treeOpen") !== "0");
  const [aiWidth, setAiWidth] = useState(() => {
    const n = Number(localStorage.getItem("kh.aiWidth"));
    return Number.isFinite(n) && n >= 280 && n <= 760 ? n : 380;
  });
  const [treeWidth, setTreeWidth] = useState(() => {
    const n = Number(localStorage.getItem("kh.treeWidth"));
    return Number.isFinite(n) && n >= 200 && n <= 480 ? n : 264;
  });
  const [draggingAi, setDraggingAi] = useState(false);
  const [draggingTree, setDraggingTree] = useState(false);
  const aiDrag = useRef<{ x: number; w: number } | null>(null);
  const treeDrag = useRef<{ x: number; w: number } | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const toggleSide = (open: boolean) => {
    setSideOpen(open);
    localStorage.setItem("kh.sideOpen", open ? "1" : "0");
  };
  const toggleTree = (open: boolean) => {
    setTreeOpen(open);
    localStorage.setItem("kh.treeOpen", open ? "1" : "0");
  };
  const startAiDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    aiDrag.current = { x: e.clientX, w: aiWidth };
    setDraggingAi(true);
  };
  const startTreeDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    treeDrag.current = { x: e.clientX, w: treeWidth };
    setDraggingTree(true);
  };

  useEffect(() => {
    if (!draggingAi) return;
    const reserved = (sideOpen ? 232 : 30) + (treeOpen ? treeWidth : 30) + 420 + 7;
    const maxWidth = () => Math.max(280, Math.min(760, window.innerWidth - reserved));
    const move = (e: PointerEvent) => {
      const d = aiDrag.current;
      if (d) setAiWidth(Math.max(280, Math.min(maxWidth(), d.w + (d.x - e.clientX))));
    };
    const up = () => {
      setDraggingAi(false);
      setAiWidth((w) => {
        localStorage.setItem("kh.aiWidth", String(Math.round(w)));
        return w;
      });
    };
    const prev = { cursor: document.body.style.cursor, select: document.body.style.userSelect };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    return () => {
      document.body.style.cursor = prev.cursor;
      document.body.style.userSelect = prev.select;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [draggingAi, sideOpen, treeOpen, treeWidth]);

  useEffect(() => {
    if (!draggingTree) return;
    const reserved = (sideOpen ? 232 : 30) + aiWidth + 14 + 320;
    const maxWidth = () => Math.max(200, Math.min(480, window.innerWidth - reserved));
    const move = (e: PointerEvent) => {
      const d = treeDrag.current;
      if (d) setTreeWidth(Math.max(200, Math.min(maxWidth(), d.w + (e.clientX - d.x))));
    };
    const up = () => {
      setDraggingTree(false);
      setTreeWidth((w) => {
        localStorage.setItem("kh.treeWidth", String(Math.round(w)));
        return w;
      });
    };
    const prev = { cursor: document.body.style.cursor, select: document.body.style.userSelect };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
    return () => {
      document.body.style.cursor = prev.cursor;
      document.body.style.userSelect = prev.select;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
  }, [draggingTree, sideOpen, aiWidth]);

  const page = loadedPage?.id === pageId ? loadedPage : null;
  const space = me?.spaces.find((s) => s.id === spaceId) ?? me?.spaces[0];
  const sourceObject = page?.objects?.find((o) => o.role === "source");
  const snapshot = page?.content?.snapshot;
  const fileName = page ? ((page.content?.filename as string | undefined) ?? page.title) : "";
  const pKind = sourceObject ? previewKind(sourceObject.mime, fileName) : null;
  /** 图片/语音/纯图 PDF 只在真的有识别正文时给摘要面板。 */
  const recognized = page && pKind ? recognizedText(pKind, page.content) : null;
  /** 识别入口：格式能解码成正文，且我是该页所属空间的管理员（系统管理员短路同权）。 */
  const canOcr =
    (!!me?.user.isSystemAdmin ||
      !!me?.spaces.some((s) => s.id === page?.spaceId && s.myRole === "admin")) &&
    manualOcrSupported(pKind, fileName);
  /** PDF 与图片要占满阅读区（去掉正文卡片内边距）；docx/csv 仍需文字边距。 */
  const fileView = !editing && !!pKind && (pKind === "pdf" || pKind === "image");
  /** `.mmd` 文件页没有二进制预览器：源码走正文围栏那套渲染器，门禁与围栏完全一致。 */
  const mmdSource =
    page && page.type === "file" && !pKind && /\.(mmd|mermaid)$/i.test(fileName)
      ? ((page.content?.markdown as string | undefined) ?? "")
      : null;
  /** `.drawio` 文件页：官方 viewer 起帧画图形，T0.5 抽取的文本正文留在下方，检索与证据锚点都不受影响。 */
  const drawioSource =
    !editing && page && page.type === "file" && !pKind && /\.drawio$/i.test(fileName) ? sourceObject : null;
  /** 三维 mesh 文件页：three 自带 loader 在本地起 WebGL 舞台；STEP/IGES 属 T3b，不进白名单。 */
  const meshSource =
    !editing && page && page.type === "file" && !pKind && !!meshExt(fileName) ? sourceObject : null;
  /** 预览类文件（PDF/图片/三维/drawio）统一满幅：正文卡去掉边框内边距，舞台自己撑高，只有一条工具栏。 */
  const stageView = fileView || !!meshSource || !!drawioSource;
  const clipView = page?.type === "webclip";
  const clipHtmlView = clipView && !!page.content?.html;

  useEffect(() => {
    if (!spaceId && me?.spaces[0]) setSpaceId(me.spaces[0].id);
  }, [me, spaceId]);

  useEffect(() => {
    if (!pageId) {
      setLoadedPage(null);
      return;
    }
    let live = true;
    api<PageDetail>(`/pages/${pageId}`)
      .then((p) => {
        if (!live) return;
        setLoadedPage(p);
        setPageError("");
        setDraft((p.content?.markdown as string) ?? "");
        setSpaceId(p.spaceId);
        setEditing(false);
        setDiagramOpen(false);
      })
      .catch((err) => {
        if (!live) return;
        setLoadedPage(null);
        setPageError(err instanceof ApiError ? err.message : String(err));
      });
    return () => {
      live = false;
    };
  }, [pageId, pageNonce]);

  /** 知识图谱证据定位：PDF 由预览页锚点跳页，其余正文按证据片段选中并滚动。 */
  useEffect(() => {
    if (!page || !evidenceTarget) {
      setEvidenceStale(false);
      return;
    }
    const stale = (evidenceTarget.pageRevision !== undefined && evidenceTarget.pageRevision !== page.revision)
      || (evidenceTarget.indexVersion !== undefined && evidenceTarget.indexVersion !== page.indexVersion);
    setEvidenceStale(stale);
    if (stale) {
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (pKind === "pdf") return;
    let observer: MutationObserver | undefined;
    let timer = 0;
    const cleanup = () => {
      observer?.disconnect();
      window.clearTimeout(timer);
    };
    const clearSelection = () => window.getSelection()?.removeAllRanges();
    const locate = () => {
      const root = document.querySelector<HTMLElement>(".reader-body .md, .reader-body .md-html, .reader-body .docx-preview, .reader-body .csv-scroll, .reader-body .extract-body");
      if (!root) return false;
      const markdown = page.content?.markdown;
      const mapped: { quote: string; occurrence: number; imageAlt?: string } = typeof markdown === "string"
        ? markdownEvidenceSelection(markdown, evidenceTarget, evidenceTarget.chunkOrdinal != null ? chunkMarkdown(markdown, { pageTitle: page.title }) : undefined)
        : { quote: evidenceTarget.quote, occurrence: 0 };
      if (mapped.imageAlt !== undefined) {
        const images = [...root.querySelectorAll<HTMLImageElement>("img")].filter((image) => image.alt === mapped.imageAlt);
        const image = images[mapped.occurrence];
        if (!image) return false;
        window.getSelection()?.removeAllRanges();
        image.tabIndex = -1;
        image.classList.add("evidence-image-target");
        image.scrollIntoView({ block: "center", behavior: "instant" });
        image.focus({ preventScroll: true });
        timer = window.setTimeout(() => image.classList.remove("evidence-image-target"), 1800);
        return true;
      }
      const range = findEvidenceRange(root, mapped.quote, mapped.occurrence);
      if (!range) return false;
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const rect = range.getBoundingClientRect();
      const host = root.closest<HTMLElement>(".wb-main");
      if (host) {
        const hostRect = host.getBoundingClientRect();
        if (rect.top < hostRect.top || rect.bottom > hostRect.bottom) host.scrollTop += rect.top - hostRect.top - host.clientHeight / 3;
      } else if (rect.top < 0 || rect.bottom > window.innerHeight) {
        window.scrollBy({ top: rect.top - window.innerHeight / 3 });
      }
      return true;
    };
    if (locate()) return clearSelection;
    const body = document.querySelector(".reader-body");
    if (body) {
      observer = new MutationObserver(() => { if (locate()) cleanup(); });
      observer.observe(body, { childList: true, subtree: true, characterData: true });
    }
    timer = window.setTimeout(cleanup, 5000);
    return () => { cleanup(); clearSelection(); };
  }, [page, evidenceTarget, pKind]);

  /** 相关页面：图谱边由 Worker 在索引后增量写入，这里只读；失败就静默不显示面板。 */
  useEffect(() => {
    setRelated([]);
    if (!pageId) return;
    let live = true;
    api<{ items: RelatedItem[] }>(`/pages/${pageId}/related?limit=5`)
      .then((r) => {
        if (live) setRelated(r.items);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pageId]);

  /**
   * 剪藏页在 Worker 写完正文前轮询刷新；最多约 2.5 分钟，失败态由服务端写回 content.status。
   */
  useEffect(() => {
    if (!page || page.type !== "webclip" || page.content?.status !== "fetching") return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries > 60) {
        window.clearInterval(timer);
        return;
      }
      setPageNonce((n) => n + 1);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [page?.id, page?.content?.status]);

  const searchSeq = useRef(0);
  const loadSearch = useCallback(async (q: string) => {
    const seq = ++searchSeq.current;
    try {
      const r = await api<{ items: SearchItem[] }>(`/search?q=${encodeURIComponent(q)}&limit=20`);
      if (seq === searchSeq.current) setResults(r.items);
    } catch (err) {
      if (seq === searchSeq.current) setToast(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!searchQ) {
      setResults(null);
      return;
    }
    setQuery(searchQ);
    void loadSearch(searchQ);
  }, [searchQ, loadSearch]);

  const runSearch = () => {
    const q = query.trim();
    if (!q) return;
    // 同一查询再按 Enter 原地重查；换查询交给路由，回流/后退都按 URL 重放。
    if (q === searchQ) void loadSearch(q);
    else nav(`/search?q=${encodeURIComponent(q)}`);
  };

  const createPage = async () => {
    if (!space) return;
    const title = window.prompt("新页面标题");
    if (!title?.trim()) return;
    try {
      const p = await api<{ id: string }>("/pages", {
        method: "POST",
        body: { spaceId: space.id, title: title.trim(), content: { markdown: `# ${title.trim()}\n\n` } },
      });
      setTreeVersion((v) => v + 1);
      nav(`/pages/${p.id}`);
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : String(err));
    }
  };

  const submitCrawl = async (spaceId: string, urls: string[]) =>
    api<CrawlBatchResult>("/crawls", { method: "POST", body: { spaceId, urls } });

  const applyCrawlResult = (result: CrawlBatchResult, spaceId: string, retry: boolean) => {
    const blocked = result.rejected.filter((item) => item.code === "CRAWL_HOST_NOT_ALLOWED");
    if (result.items.length) {
      setTreeVersion((v) => v + 1);
      nav(`/pages/${result.items[0]!.pageId}`);
    }
    if (blocked.length) {
      const hosts = crawlHosts(blocked.map((item) => item.url));
      const urls = [...new Set(blocked.map((item) => item.url))];
      if (retry) {
        setPendingCrawl({ spaceId, urls });
        throw new Error(`域名仍未通过白名单校验：${hosts.join("、")}`);
      }
      setPendingCrawl({ spaceId, urls });
      setToast(`域名不在抓取白名单：${hosts.join("、")}。是否加入白名单？`);
      return;
    }
    setPendingCrawl(null);
    if (result.rejected.length) {
      setToast(`已提交 ${result.items.length} 条，拒绝 ${result.rejected.length} 条：${result.rejected[0]!.message}`);
    } else {
      setToast(`已提交 ${result.items.length} 条抓取任务`);
    }
  };

  const clipWeb = async () => {
    const target = editableSpaces.find((s) => s.id === space?.id) ?? editableSpaces[0];
    if (!target) {
      setToast("没有可写的空间，请先联系管理员授权");
      return;
    }
    const raw = window.prompt("粘贴网页链接（可多行，最多 10 条）", "https://");
    if (!raw?.trim()) return;
    const urls = raw
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);
    try {
      applyCrawlResult(await submitCrawl(target.id, urls), target.id, false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 400 && err.message.includes("白名单为空")) {
        if (crawlHosts(urls).length) {
          setPendingCrawl({ spaceId: target.id, urls });
          setToast("抓取白名单为空，是否加入白名单？");
          return;
        }
      }
      setToast(crawlErrorMessage(err));
    }
  };

  const retryWhitelistedCrawl = async () => {
    if (!pendingCrawl) return;
    applyCrawlResult(await submitCrawl(pendingCrawl.spaceId, pendingCrawl.urls), pendingCrawl.spaceId, true);
  };

  /**
   * 导出 PDF：交给浏览器打印，「另存为 PDF」的默认文件名取文档标题。
   * 剪藏正文的图片带 loading="lazy"，打印布局不触发懒加载，视口外的图会打成空白；
   * 打印前统一改成 eager 并等加载/解码完成（最多 4 秒，失败的图不阻塞）。
   */
  const printPdf = async () => {
    if (!page) return;
    const imgs = Array.from(document.querySelectorAll<HTMLImageElement>(".reader-body img"));
    await Promise.race([
      Promise.all(imgs.map(async (img) => {
        if (img.loading === "lazy") img.loading = "eager";
        if (!img.complete) {
          const loaded = new Promise<void>((resolve) => {
            img.addEventListener("load", () => resolve(), { once: true });
            img.addEventListener("error", () => resolve(), { once: true });
          });
          img.src = img.src;
          await loaded;
        }
        try { await img.decode(); } catch {}
      })),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    const prev = document.title;
    document.title = page.title || "网页剪藏";
    window.addEventListener("afterprint", () => { document.title = prev; }, { once: true });
    window.print();
  };

  const save = async () => {
    if (!page) return;
    try {
      const saved = await api<{ revision: number; indexVersion: number }>(`/pages/${page.id}/content`, {
        method: "PUT",
        headers: { "if-match": String(page.revision) },
        body: { markdown: draft, title: page.title },
      });
      setLoadedPage({ ...page, content: { ...page.content, markdown: draft }, revision: saved.revision });
      setEditing(false);
      setToast("已保存，后台重建索引");
    } catch (err) {
      setToast(err instanceof ApiError ? err.message : String(err));
    }
  };

  const openDiagram = () => {
    const editor = editorRef.current;
    const start = editor?.selectionStart ?? draft.length;
    const end = editor?.selectionEnd ?? draft.length;
    setDiagramSelection(draft.slice(start, end));
    setDiagramRange({ start, end });
    setDiagramOpen(true);
  };

  const insertDiagram = (markdown: string) => {
    if (!diagramRange) return;
    const start = Math.min(diagramRange.start, draft.length);
    const end = Math.min(diagramRange.end, draft.length);
    setDraft((current) => {
      const before = current.slice(0, start);
      const after = current.slice(end);
      const prefix = before && !before.endsWith("\n") ? "\n\n" : "";
      const suffix = after && !after.startsWith("\n") ? "\n\n" : "";
      return `${before}${prefix}${markdown}${suffix}${after}`;
    });
    setToast("图示已插入草稿，请保存文档");
    requestAnimationFrame(() => {
      const target = editorRef.current;
      if (!target) return;
      const insertedAt = target.value.indexOf(markdown, Math.max(0, start - 2));
      const cursor = Math.min(insertedAt >= 0 ? insertedAt + markdown.length : start + markdown.length, target.value.length);
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  };

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const mobile = useViewport() === "mobile";

  const editableSpaces = useMemo(
    () => (me?.spaces ?? []).filter((s) => s.myRole === "admin" || s.myRole === "editor"),
    [me],
  );

  const watchJob = (jobId: string, name: string) => {
    let tries = 0;
    const timer = window.setInterval(async () => {
      tries += 1;
      try {
        const job = await api<Job>(`/jobs/${jobId}`);
        if (job.status === "ready") {
          window.clearInterval(timer);
          setUpStatus(`《${name}》索引完成，可以提问了`);
          setTreeVersion((v) => v + 1);
        } else if (job.status === "failed") {
          window.clearInterval(timer);
          setUpStatus(`《${name}》索引失败：${job.errorMessage ?? job.errorCode ?? "未知原因"}`);
        } else {
          setUpStatus(`《${name}》${job.status}…`);
        }
      } catch {
        /* keep polling */
      }
      if (tries > 90) {
        window.clearInterval(timer);
        setUpStatus("");
      }
    }, 2000);
  };

  const uploadFile = async (file: File, description?: string): Promise<void> => {
    const target = editableSpaces.find((s) => s.id === space?.id) ?? editableSpaces[0];
    if (!target) {
      setToast("没有可写的空间，请先联系管理员授权");
      return;
    }
    setUpStatus(`上传中：${file.name}`);
    const fd = new FormData();
    fd.append("file", file);
    fd.append("spaceId", target.id);
    if (description) fd.append("description", description);
    try {
      const r = await api<{ pageId: string; jobId: string; parsed: boolean }>("/uploads", {
        method: "POST",
        body: fd,
      });
      setUpStatus(r.parsed ? `《${file.name}》已解析，索引中…` : `《${file.name}》已上传，等待解析…`);
      watchJob(r.jobId, file.name);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : String(err);
      if (!description && msg.includes("description")) {
        const desc = window.prompt(`「${file.name}」暂不支持自动解析，请用一句话描述内容：`);
        if (desc?.trim()) return uploadFile(file, desc.trim());
      }
      setUpStatus("");
      setToast(`上传失败：${msg}`);
    }
  };

  const newNoteButton = (compact: boolean) => (
    <button className="btn btn-sm" onClick={() => void createPage()} disabled={!space}>
      {compact ? "＋" : "＋ 新建笔记"}
    </button>
  );

  /** 顶栏操作：抓取网页 + 新建笔记（手机版收成图标按钮）。 */
  const topActions = (compact: boolean) => (
    <>
      <button
        className={compact ? "btn btn-sm icon-btn" : "btn btn-sm"}
        onClick={() => void clipWeb()}
        disabled={!editableSpaces.length}
        title="粘贴链接抓取网页"
        aria-label="抓取网页"
      >
        {compact ? <GlobeIcon size={16} /> : "＋ 抓取网页"}
      </button>
      {newNoteButton(compact)}
    </>
  );

  const spaceAside = mobile || sideOpen ? (
    <aside className="wb-side">
      <div className="side-section panel-head">
        <span>空间</span>
        <button className="fold-btn" title="收起空间栏" onClick={() => toggleSide(false)}>
          ‹
        </button>
      </div>
      {(me?.spaces ?? []).map((s) => (
        <div
          key={s.id}
          className={`space-item ${s.id === space?.id ? "on" : ""}`}
          onClick={() => {
            setSpaceId(s.id);
            nav("/");
          }}
        >
          <span className="space-dot" />
          <span className="tree-label">{s.name}</span>
        </div>
      ))}
      {!me?.spaces.length && <div className="empty">还没有可访问的空间</div>}
      <div className="spacer" />
    </aside>
  ) : (
    <button className="panel-rail" title="展开空间栏" onClick={() => toggleSide(true)}>
      空间
    </button>
  );

  const treePane = space && (
    <PageTree
      key={`${space.id}:${treeVersion}`}
      spaceId={space.id}
      activeId={pageId}
      collapsed={!treeOpen && !mobile}
      onCollapse={() => toggleTree(false)}
      onExpand={() => toggleTree(true)}
      onOpen={(id) => nav(`/pages/${id}`)}
    />
  );

  const docPane = (
    <>
      {/* 手机上不再放独立检索入口：找文件直接问 AI，引用卡片点进去就是原文。 */}
      {!mobile && (
        <div className="search-bar">
          <input
            className="input"
            placeholder="搜索或找到相关文件（Enter）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void runSearch()}
          />
          <button className="btn btn-primary btn-sm" onClick={() => void runSearch()}>
            搜索
          </button>
          {searchQ && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setQuery("");
                nav("/");
              }}
            >
              清除
            </button>
          )}
        </div>
      )}

      {searchQ ? (
        <div className="dash">
          <h1>搜索结果</h1>
          <p className="hint">{searchQ} · {results ? `${results.length} 条` : "搜索中…"}</p>
          <div className="search-results">
            {(results ?? []).map((r) => (
              <div key={r.pageId} className="card result-card" onClick={() => nav(`/pages/${r.pageId}`)}>
                <div className="result-title">
                  {r.title}
                  <span className="badge">{r.type}</span>
                </div>
                <div className="result-snippet"><Highlight text={r.snippet} /></div>
              </div>
            ))}
          </div>
        </div>
      ) : page ? (
        <div className={`reader ${stageView ? "reader-file" : ""} ${clipView ? "reader-clip" : ""}`}>
          <div className="reader-head">
            <div style={{ flex: 1 }}>
              <h1>{page.title}</h1>
              <div className="reader-meta">
                <span className="badge">{page.type === "webclip" ? "网页剪藏" : page.type}</span>
                <span className={`badge ${page.status === "published" ? "badge-ok" : "badge-warn"}`}>
                  {page.status}
                </span>
                <span>更新 {fmtTime(page.updatedAt)}</span>
                <span>版本 r{page.revision}</span>
                {sourceObject && <span>大小 {fmtBytes(sourceObject.size)}</span>}
                <span>我的权限：{page.myLevel}</span>
                {page.type === "webclip" && (
                  <>
                    {typeof page.content?.url === "string" && (
                      <a href={page.content.url} target="_blank" rel="noreferrer">
                        原文 ↗
                      </a>
                    )}
                    {page.content?.fetchedAt && <span>抓取于 {fmtTime(page.content.fetchedAt)}</span>}
                  </>
                )}
              </div>
              {page.type === "webclip" && typeof page.content?.url === "string" && (
                <div className="clip-print-src">
                  来源：{page.content.url}
                  {page.content.fetchedAt ? ` · 抓取于 ${fmtTime(page.content.fetchedAt)}` : ""}
                </div>
              )}
            </div>
            {sourceObject && !pKind && (
              <a className="btn btn-sm" href={`/pages/${page.id}/objects/${sourceObject.id}/download`}>
                下载原文件
              </a>
            )}
            {snapshot && (
              <button
                className="btn btn-sm"
                onClick={printPdf}
                title="打开打印预览，目标选「另存为 PDF」即可保存为 PDF 文件"
              >
                下载 PDF
              </button>
            )}
            {(page.myLevel === "admin" || page.myLevel === "editor") && page.type === "note" && (
              editing ? (
                <>
                  <button className="btn btn-sm" onClick={() => { setEditing(false); setDiagramOpen(false); }}>取消</button>
                  <button className="btn btn-primary btn-sm" onClick={() => void save()}>保存</button>
                </>
              ) : (
                <button className="btn btn-sm" onClick={() => setEditing(true)}>编辑</button>
              )
            )}
          </div>
          <div className={`reader-body ${stageView ? "reader-body-file" : ""} ${clipHtmlView ? "reader-body-clip" : ""} ${recognized ? "has-extract" : ""}`}>
            {evidenceStale && <div className="kg-notice">原文已更新，证据已过期；为避免误定位，请返回图谱查看当前版本。</div>}
            {editing ? (
              <div className="reader-editor">
                <div className="reader-editor-toolbar">
                  <span className="hint">Markdown 编辑器</span>
                  <button
                    className="btn btn-sm"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={openDiagram}
                  >
                    AI 绘图
                  </button>
                </div>
                {diagramOpen && page && (
                  <AiDiagramPanel
                    key={page.id}
                    pageId={page.id}
                    pageTitle={page.title}
                    revision={page.revision}
                    selectedText={diagramSelection}
                    onInsert={insertDiagram}
                    onClose={() => setDiagramOpen(false)}
                  />
                )}
                <textarea ref={editorRef} value={draft} onChange={(e) => setDraft(e.target.value)} disabled={diagramOpen} />
              </div>
            ) : pKind && sourceObject ? (
              <ObjectPreview
                pageId={page.id}
                objectId={sourceObject.id}
                kind={pKind}
                filename={fileName}
                size={sourceObject.size}
                canOcr={canOcr}
                recognized={recognized}
                anchor={evidenceStale ? undefined : evidenceTarget?.anchor}
                onIngested={() => setPageNonce((n) => n + 1)}
              />
            ) : page.type === "webclip" && page.content?.status === "fetching" ? (
              <div className="empty">正在抓取并清洗网页正文…</div>
            ) : page.type === "webclip" && page.content?.status === "failed" ? (
              <div className="empty">
                抓取失败：{page.content.error?.message ?? "未知原因"}。可删除本页后重新提交链接。
              </div>
            ) : page.type === "webclip" && page.content?.html ? (
              // 服务端已按白名单清洗（去脚本/事件/iframe），这里按原版排版渲染以保留表格与图片。
              <ClipHtml html={page.content.html} />
            ) : meshSource ? (
              <MeshPreview
                key={meshSource.id}
                pageId={page.id}
                objectId={meshSource.id}
                filename={fileName}
                size={meshSource.size}
              />
            ) : drawioSource ? (
              <>
                <DrawioPreview
                  key={drawioSource.id}
                  pageId={page.id}
                  objectId={drawioSource.id}
                  filename={fileName}
                  size={drawioSource.size}
                />
                {/* 抽取正文落在 content.pages[].text（markdown 只给文本类文件），没有它才退回空页提示。 */}
                <div className="file-extract">
                  <Markdown
                    text={parsedText(page.content) || (page.content?.markdown as string) || "（图形已渲染，正文抽取中……）"}
                  />
                </div>
              </>
            ) : mmdSource ? (
              <div className="md">
                <MermaidSource code={mmdSource} />
              </div>
            ) : (
              <Markdown text={(page.content?.markdown as string) || "（空页面）"} />
            )}
          </div>
          {!editing && related.length > 0 && (
            <div className="related">
              <div className="related-head">
                相关页面
                <span className="hint">引用 · 相似度 · 主题</span>
              </div>
              <div className="related-list">
                {related.map((r) => (
                  <button
                    key={r.pageId}
                    className="related-item"
                    onClick={() => nav(`/pages/${r.pageId}`)}
                    title={`${r.spaceName}${r.keywords.length ? ` · ${r.keywords.join("、")}` : ""}`}
                  >
                    <span className={`related-kind k-${r.kinds[0]}`}>
                      {r.kinds.map((k) => (k === "link" ? "引用" : k === "semantic" ? "相似" : "主题")).join("·")}
                    </span>
                    <span className="related-title">{r.title}</span>
                    <span className="related-space">{r.spaceName}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : pageError ? (
        <div className="empty">{pageError}</div>
      ) : (
        <Dashboard onOpen={(id) => nav(`/pages/${id}`)} />
      )}
    </>
  );

  const aiPane = (
    <AiPanel
      pageId={pageId && page ? page.id : undefined}
      pageTitle={page?.title}
      onOpenPage={(id) => nav(`/pages/${id}`)}
    />
  );

  return (
    <div className={mobile ? "wb-root is-mobile" : "wb-root"}>
      {mobile ? (
        <MobileShell
          spaceAside={spaceAside}
          tree={treePane}
          doc={docPane}
          ai={aiPane}
          newNote={topActions(true)}
          canUpload={editableSpaces.length > 0}
          uploadStatus={upStatus}
          onUpload={(file) => void uploadFile(file)}
        />
      ) : (
        <>
          <TopBar mode="workbench" right={topActions(false)} />
          <div
            className="wb-page"
            style={{ "--ai-width": `${aiWidth}px`, "--tree-width": `${treeWidth}px` } as CSSProperties}
          >
            {spaceAside}
            {treePane}
            {treeOpen && space && (
              <div
                className={`wb-tree-splitter ${draggingTree ? "on" : ""}`}
                title="拖动调整目录与预览区宽度"
                onPointerDown={startTreeDrag}
              />
            )}
            <main className="wb-main">{docPane}</main>
            <div
              className={`wb-splitter ${draggingAi ? "on" : ""}`}
              title="拖动调整文档与问答栏宽度"
              onPointerDown={startAiDrag}
            />
            {aiPane}
          </div>
        </>
      )}
      {toast && <div className="toast">{toast}</div>}
      {pendingCrawl && (
        <CrawlWhitelistDialog
          urls={pendingCrawl.urls}
          canManage={me?.user.isSystemAdmin === true}
          onCancel={() => setPendingCrawl(null)}
          onConfirmed={retryWhitelistedCrawl}
        />
      )}
    </div>
  );
}

/** 手机 H5 版式：顶栏 + 单栏正文，空间与目录收进左滑抽屉，文档/问答用底部标签切换。 */
function MobileShell({
  spaceAside,
  tree,
  doc,
  ai,
  newNote,
  canUpload,
  uploadStatus,
  onUpload,
}: {
  spaceAside: ReactNode;
  tree: ReactNode;
  doc: ReactNode;
  ai: ReactNode;
  newNote: ReactNode;
  canUpload: boolean;
  uploadStatus: string;
  onUpload: (file: File) => void;
}) {
  const [drawer, setDrawer] = useState(false);
  const [tab, setTab] = useState<"doc" | "ai">("doc");

  return (
    <>
      <TopBar mode="workbench" right={newNote} />
      <div className="wb-page">
        {drawer && <div className="wb-mask" onClick={() => setDrawer(false)} />}
        <aside className={`wb-drawer${drawer ? " on" : ""}`} aria-label="空间与目录">
          <div className="drawer-head">
            <strong>空间与目录</strong>
            <button className="btn btn-ghost btn-sm icon-btn" onClick={() => setDrawer(false)} aria-label="关闭目录">
              <CloseIcon size={16} />
            </button>
          </div>
          <div
            className="drawer-body"
            onClick={(e) => {
              // 抽屉里选完空间或文档就收起，手机屏幕放不下「选完还挡着正文」。
              if ((e.target as HTMLElement).closest(".tree-row, .space-item")) setDrawer(false);
            }}
          >
            {spaceAside}
            {tree}
          </div>
        </aside>
        <main className="wb-main">{tab === "doc" ? doc : ai}</main>
      </div>
      {uploadStatus && <div className="m-upload-status">{uploadStatus}</div>}
      <nav className="m-tabbar" aria-label="视图切换">
        <button className={`m-tab${drawer ? " on" : ""}`} onClick={() => setDrawer(true)}>
          <ListIcon size={18} />
          <span>目录</span>
        </button>
        <button className={`m-tab${tab === "doc" ? " on" : ""}`} onClick={() => setTab("doc")}>
          <DeskIcon size={18} />
          <span>文档</span>
        </button>
        <button className={`m-tab${tab === "ai" ? " on" : ""}`} onClick={() => setTab("ai")}>
          <ChatIcon size={18} />
          <span>问答</span>
        </button>
        {canUpload && (
          <label className="m-tab" title="上传文件到当前空间">
            <UploadIcon size={18} />
            <span>上传</span>
            <input
              type="file"
              style={{ display: "none" }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onUpload(file);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </nav>
    </>
  );
}

function PageTree({
  spaceId,
  activeId,
  collapsed,
  onCollapse,
  onExpand,
  onOpen,
}: {
  spaceId: string;
  activeId?: string;
  collapsed: boolean;
  onCollapse: () => void;
  onExpand: () => void;
  onOpen: (id: string) => void;
}) {
  const [docs, setDocs] = useState<PageNode[] | null>(null);
  const [closedCats, setClosedCats] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        let cursor: string | null = null;
        let acc: PageNode[] = [];
        do {
          const r: ListEnvelope<PageNode> = await api<ListEnvelope<PageNode>>(
            `/spaces/${spaceId}/pages?flat=1&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          );
          if (!alive) return;
          acc = acc.concat(r.items);
          setDocs(acc);
          cursor = r.hasMore ? r.nextCursor : null;
        } while (cursor);
      } catch (err) {
        if (alive) setError(err instanceof ApiError ? err.message : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [spaceId]);

  const groups = useMemo(() => {
    const list = (docs ?? []).filter((n) => n.type !== "folder");
    return CATEGORIES.map((c) => ({
      ...c,
      nodes: list.filter((n) => categoryOf(n) === c.id),
    })).filter((g) => g.nodes.length > 0);
  }, [docs]);

  if (collapsed) {
    return (
      <button className="panel-rail" title="展开目录" onClick={onExpand}>
        目录
      </button>
    );
  }

  return (
    <aside className="wb-tree">
      <div className="side-section panel-head">
        <span>目录</span>
        <button className="fold-btn" title="收起目录" onClick={onCollapse}>
          ‹
        </button>
      </div>
      {error && <div className="empty">{error}</div>}
      {!error && !docs && <div className="empty">正在载入目录…</div>}
      {!error && docs && groups.length === 0 && <div className="empty">空空间</div>}
      {groups.map((g) => (
        <div key={g.id} className="cat-group">
          <div
            className="cat-head"
            onClick={() => setClosedCats((prev) => ({ ...prev, [g.id]: !prev[g.id] }))}
          >
            <span className="caret">{closedCats[g.id] ? "▶" : "▼"}</span>
            <span className="cat-label">{g.label}</span>
            <span className="cat-count">{g.nodes.length}</span>
          </div>
          {!closedCats[g.id] &&
            g.nodes.map((n) => {
              const ext = fileExt(n.filename || n.title).toUpperCase();
              return (
                <div
                  key={n.id}
                  className={`tree-row cat-row ${n.id === activeId ? "on" : ""}`}
                  onClick={() => onOpen(n.id)}
                >
                  <span className="tree-label" title={n.title}>
                    {n.title}
                  </span>
                  {ext && <span className="tree-ext">{ext}</span>}
                </div>
              );
            })}
        </div>
      ))}
    </aside>
  );
}

function Dashboard({ onOpen }: { onOpen: (id: string) => void }) {
  const { me } = useAuth();
  void onOpen;
  return (
    <div className="dash">
      <h1>工作台</h1>
      <p className="hint">已登录 {me?.user.email} · 从左侧目录打开文档，或在顶部搜索。</p>
      <div className="cards">
        <div className="card stat">
          <span className="hint">可访问空间</span>
          <span className="n">{me?.spaces.length ?? 0}</span>
        </div>
        <div className="card stat">
          <span className="hint">身份</span>
          <span className="n" style={{ fontSize: 16 }}>
            {me?.user.isSystemAdmin ? "系统管理员" : me?.spaces[0]?.myRole ?? "只读"}
          </span>
        </div>
        <div className="card stat">
          <span className="hint">快捷操作</span>
          <span className="hint">顶栏「＋新建笔记」；右侧面板可直接问知识库。</span>
        </div>
      </div>
      <h2 style={{ fontSize: 16, marginTop: 24 }}>空间</h2>
      <div className="cards">
        {(me?.spaces ?? []).map((s) => (
          <div key={s.id} className="card stat">
            <strong>{s.name}</strong>
            <span className="hint">{s.description || s.slug}</span>
            <span className="badge badge-soft" style={{ alignSelf: "flex-start" }}>{s.myRole}</span>
          </div>
        ))}
        {!me?.spaces.length && <div className="empty">还没有可访问的空间。</div>}
      </div>
    </div>
  );
}

function AiPanel({
  pageId,
  pageTitle,
  onOpenPage,
}: {
  pageId?: string;
  pageTitle?: string;
  onOpenPage: (id: string) => void;
}) {
  const [messages, setMessages] = useState<
    Array<{
      id: number;
      role: "user" | "assistant";
      text: string;
      citations?: Citation[];
      error?: boolean;
      degraded?: string;
    }>
  >([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [model, setModel] = useState<string>();
  const [cloud, setCloud] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMessages([]);
    setSessionId(undefined);
  }, [pageId]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  const send = async () => {
    const q = input.trim();
    if (!q || busy) return;
    setInput("");
    setBusy(true);
    const uid = Date.now();
    const aid = uid + 1;
    setMessages((prev) => [...prev, { id: uid, role: "user", text: q }, { id: aid, role: "assistant", text: "" }]);
    const ctrl = new AbortController();
    try {
      await streamAi(
        pageId ? "/ai/page-ask" : "/ai/chat",
        { message: q, ...(pageId ? { pageId } : {}), ...(sessionId ? { sessionId } : {}) },
        {
          onMeta: (meta) => {
            if (typeof meta.sessionId === "string") setSessionId(meta.sessionId);
            if (typeof meta.model === "string") setModel(meta.model);
            setCloud(meta.cloud === true);
          },
          onDelta: (text) =>
            setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, text: m.text + text } : m))),
          onCitations: (items) =>
            setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, citations: items } : m))),
          onDone: (info) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === aid ? { ...m, degraded: info.degraded } : m,
              ),
            ),
          onError: (err) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === aid ? { ...m, text: m.text || err.message, error: true } : m)),
            ),
        },
        ctrl.signal,
      );
    } catch (err) {
      const msg = err instanceof ApiError ? `${err.code}：${err.message}` : String(err);
      setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, text: msg, error: true } : m)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="wb-ai">
      <div className="ai-head">
        <h3>AI {pageId ? "文档问答" : "全库问答"}</h3>
        {model && <span className="badge badge-soft">{model}{cloud ? " · 云端" : ""}</span>}
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setMessages([]);
            setSessionId(undefined);
          }}
        >
          新
        </button>
      </div>
      <div className="ai-scope" style={{ padding: "6px 16px" }}>
        {pageId ? `范围：${pageTitle ?? "当前文档"}` : "范围：全部可见空间"}
      </div>
      <div className="ai-msgs" ref={listRef}>
        {messages.length === 0 && (
          <div className="hint">
            {pageId ? "针对当前文档提问，回答只引用本文。" : "问整个知识库，也可以让我找文件，回答会标注引用来源。"}
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role === "user" ? "msg-user" : "msg-assistant"}`}>
            <div className="bubble" style={m.error ? { color: "#b42318" } : undefined}>
              {m.role === "assistant" ? (m.text ? <Markdown text={m.text} streaming={busy && m.id === messages[messages.length - 1]?.id} /> : "…") : m.text}
            </div>
            {m.degraded && <div className="notice-degraded">{DEGRADED_TEXT[m.degraded] ?? "已降级为知识库检索"}</div>}
            {m.citations?.length ? (
              <div className="cite-list">
                {m.citations.map((c, i) => (
                  <div
                    key={c.chunkId}
                    className="cite-card"
                    style={{ cursor: c.pageId ? "pointer" : undefined }}
                    onClick={() => c.pageId && onOpenPage(c.pageId)}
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
            ) : null}
          </div>
        ))}
      </div>
      <div className="ai-composer">
        <textarea
          value={input}
          rows={2}
          placeholder={pageId ? "问本文…" : "问知识库…"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="btn btn-primary btn-sm" onClick={() => void send()} disabled={busy || !input.trim()}>
          {busy ? <span className="spin" /> : "发送"}
        </button>
      </div>
    </aside>
  );
}