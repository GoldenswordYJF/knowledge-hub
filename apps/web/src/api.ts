export type User = {
  id: string;
  email: string;
  name: string;
  isSystemAdmin: boolean;
  kind: string;
};

export type Space = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  kind?: string;
  createdAt: string;
  archivedAt?: string | null;
  myRole: string;
};

export type Me = { user: User; spaces: Space[]; canMaintain: boolean };

export type Citation = {
  chunkId: string;
  pageId: string | null;
  title: string;
  anchor: Record<string, unknown>;
  snippet: string;
};

export type PageDetail = {
  id: string;
  spaceId: string;
  parentId: string | null;
  type: string;
  title: string;
  status: string;
  publicState: string;
  revision: number;
  indexVersion: number;
  content: {
    schema?: string;
    markdown?: string;
    html?: string;
    images?: { total: number; downloaded: number };
    filename?: string;
    mime?: string;
    pages?: Array<{ pageNo?: number; page_no?: number; text?: string }>;
    parse?: { format?: string; warnings?: string[]; meta?: Record<string, unknown> };
    url?: string;
    finalUrl?: string;
    status?: string;
    fetchedAt?: string | null;
    siteName?: string;
    textChars?: number;
    error?: { code?: string; message?: string };
    snapshot?: { objectId: string; sha256: string; bytes: number; mime: string };
  };
  objects?: Array<{ role: string; id: string; mime: string; size: number | string }>;
  updatedAt: string;
  myLevel: string;
};

export type PageNode = {
  id: string;
  space_id: string;
  parent_id: string | null;
  title: string;
  type: string;
  status: string;
  filename?: string | null;
  mime?: string | null;
  position?: number;
  createdAt?: string;
  updatedAt?: string;
};

/** 签名游标列表信封（M2-A A.1）：hasMore=false ⇒ nextCursor=null。 */
export type ListEnvelope<T> = { items: T[]; nextCursor: string | null; hasMore: boolean };

export type TrashItem = {
  id: string;
  title: string;
  type: string;
  filename: string | null;
  mime: string | null;
  deletedAt: string;
  subtreeDocs: number;
  bytes: string;
  purgeAt: string;
};

export type SearchItem = {
  pageId: string;
  spaceId: string;
  title: string;
  type: string;
  snippet: string;
  anchor: Record<string, unknown>;
  score: number;
  updatedAt: string;
  badges: string[];
};

export type Approval = {
  id: string;
  type: string;
  targetType: string;
  targetId: string | null;
  targetName: string | null;
  requestedBy: string;
  requesterName: string | null;
  requesterEmail: string | null;
  status: string;
  payload: { providerId?: string; model?: string; purposes?: string[]; note?: string };
  providerName: string | null;
  comment: string | null;
  decidedBy: string | null;
  deciderName: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ApprovalOptions = {
  spaces: Array<{ id: string; name: string }>;
  providers: Array<{ id: string; name: string; models: string[]; cloud: boolean }>;
  purposes: string[];
};

export type Provider = {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  models: string[];
  discovered: {
    models?: string[];
    canonicalBaseUrl?: string;
    canonicalConfirmed?: boolean;
    fetchedAt?: string;
    overrides?: Record<string, unknown>;
    cloud?: boolean;
  };
  enabled: boolean;
  /** 云端 Provider 需按空间审批后才能调用。 */
  cloud: boolean;
  createdAt: string;
};

export type Route = {
  id: string;
  scopeType: string;
  purpose: string;
  providerId: string;
  model: string;
  params: Record<string, unknown> | null;
  provider: { id: string; name: string; kind: string; enabled: boolean; baseUrl: string };
};

export type SystemSettings = {
  registration: "closed" | "open";
  upload: { maxMb: number };
  crawl: { whitelist: string[] };
  public: { requireApproval: boolean };
  retention: { days: number };
  graph: { crossSpace: boolean };
  updatedAt: Record<string, string | null>;
};

export type PageEdgeKind = "link" | "semantic" | "topic";

export type RelatedItem = {
  pageId: string;
  title: string;
  type: string;
  spaceId: string;
  spaceName: string;
  kinds: PageEdgeKind[];
  weight: number;
  keywords: string[];
};

export type GraphNode = {
  id: string;
  title: string;
  type: string;
  spaceId: string;
  spaceName: string;
  chunks: number;
  degree: number;
  clusterId: string;
  summary: string;
};

export type GraphPayload = {
  nodes: GraphNode[];
  edges: Array<{ from: string; to: string; kind: PageEdgeKind; kinds: PageEdgeKind[]; weight: number }>;
  clusters: Array<{ id: string; label: string; size: number }>;
  truncated: boolean;
};

export type KnowledgeOntologyType = {
  key: string;
  label: string;
  description: string;
  color: string;
};

export type KnowledgeOntologyRelationType = KnowledgeOntologyType & {
  directed: boolean;
};

export type KnowledgeOntology = {
  id: string;
  spaceId: string;
  version: number;
  status: "draft" | "published" | "archived";
  types: KnowledgeOntologyType[];
  relationTypes: KnowledgeOntologyRelationType[];
  createdAt: string;
  publishedAt: string | null;
};

export type KnowledgeNode = {
  id: string;
  type: string;
  name: string;
  normalizedName: string;
  sense: string;
  pageCount: number;
  confidence: number;
  definition: string;
  reviewStatus: "pending" | "confirmed" | "rejected";
};

export type KnowledgeEdge = {
  key: string;
  src: { id: string; name: string; type: string };
  dst: { id: string; name: string; type: string };
  type: string;
  confidence: number;
  value: string | null;
  unit: string | null;
  condition: string | null;
  directed?: boolean;
  evidence: {
    pageId: string;
    pageTitle: string;
    chunkId: string | null;
    chunkOrdinal: number | null;
    pageRevision: number;
    indexVersion: number;
    startOffset: number;
    endOffset: number;
    quote: string;
    anchor: Record<string, unknown>;
  };
  reviewStatus: "pending" | "confirmed" | "rejected";
};

export type KnowledgeGraphPayload = {
  runId: string | null;
  nodes: KnowledgeNode[];
  edges: KnowledgeEdge[];
  totalNodes: number;
  totalEdges: number;
  nextCursor: string | null;
  edgesTruncated: boolean;
};

export type KnowledgeRelationsPayload = {
  runId: string | null;
  items: KnowledgeEdge[];
  nextCursor: string | null;
};

export type KnowledgeEvidence = {
  id: string;
  pageId: string;
  pageTitle: string;
  chunkId: string | null;
  anchor: Record<string, unknown>;
  quote: string;
  confidence: number;
  chunkOrdinal: number | null;
  pageRevision: number;
  indexVersion: number;
  startOffset: number;
  endOffset: number;
};

export type KnowledgeNodeDetailPayload = {
  runId: string;
  node: Pick<KnowledgeNode, "id">;
  evidence: KnowledgeEvidence[];
  nextCursor: string | null;
};

export type KnowledgeNodeRelationsPayload = {
  runId: string;
  items: KnowledgeEdge[];
  nextCursor: string | null;
};

/** 阅读器定位信息；随页面路由传递，不改变现有 /pages/:pageId 导航。 */
export type EvidenceTarget = {
  chunkId: string | null;
  chunkOrdinal?: number | null;
  anchor: Record<string, unknown>;
  quote: string;
  startOffset: number;
  endOffset: number;
  pageRevision?: number;
  indexVersion?: number;
};

export type KnowledgeStatus = {
  spaceId: string;
  activeRunId: string | null;
  active: { id: string; status: string; createdAt: string; stats?: Record<string, unknown> } | null;
  running: { id: string; status: string; error: string | null } | null;
  dirtyPages: number;
  ontology: KnowledgeOntology | null;
  draftOntology: KnowledgeOntology | null;
};

export type SettingChange = { key: string; from: unknown; to: unknown };

export type HealthCheck = { ok: boolean; ms?: number; [key: string]: unknown };

export type AdminHealth = {
  status: "ok" | "degraded" | "down";
  ts: string;
  uptimeSec: number;
  warnings: string[];
  checks: {
    db: HealthCheck;
    redis: HealthCheck;
    storage: HealthCheck & { driver?: string; root?: string; freeBytes?: number; exists?: boolean };
    chat: HealthCheck & { models?: number };
    embed: HealthCheck & { models?: number };
    queue: { ok: boolean; counts: Record<string, number>; backlog: number; error?: string };
  };
};

export type Backup = {
  id: string;
  kind: string;
  status: "running" | "success" | "failed";
  manifest: {
    database?: { bytes?: number; dumpMs?: number; pgVersion?: string };
    objects?: { files?: number; bytes?: number };
    counts?: Record<string, number>;
    embedModels?: string[];
  };
  storagePath: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  creator: { name: string; email: string } | null;
};

export type Job = {
  id: string;
  pageId: string;
  kind: string;
  status: string;
  parser: string | null;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
  page?: { title: string; spaceId: string } | null;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function csrfToken(): string {
  const m = document.cookie.match(/(?:^|;\s*)kh_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]!) : "";
}

type Init = Omit<RequestInit, "body"> & { body?: unknown };

function apiPath(path: string): string {
  return path.startsWith("/api/") ? path : `/api/v1${path}`;
}

export async function api<T>(path: string, init: Init = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? "GET").toUpperCase();
  let body: BodyInit | undefined;
  if (init.body instanceof FormData) {
    body = init.body;
  } else if (init.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.body);
  }
  if (method !== "GET" && method !== "HEAD") headers.set("x-csrf-token", csrfToken());
  const res = await fetch(apiPath(path), { ...init, method, headers, body, credentials: "include" });
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = res.statusText;
    let details: unknown;
    try {
      const data = (await res.json()) as {
        code?: string;
        message?: string | string[];
        details?: unknown;
        error?: { code?: string; message?: string | string[]; details?: unknown };
      };
      const error = data.error ?? data;
      if (error.code) code = error.code;
      if (Array.isArray(error.message)) message = error.message.join("；");
      else if (error.message) message = error.message;
      details = error.details;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, code, message, details);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type AiHandlers = {
  onMeta?: (meta: Record<string, unknown>) => void;
  onDelta?: (text: string) => void;
  onCitations?: (items: Citation[]) => void;
  onDone?: (info: { usage: { input: number; output: number }; verified: boolean; degraded?: string }) => void;
  onError?: (err: { code: string; message: string }) => void;
};

/** POST + SSE：EventSource 无法带 CSRF 头，必须 fetch 流式读取（实现计划 §6 M1-D 约束）。 */
export async function streamAi(
  path: "/ai/chat" | "/ai/page-ask",
  payload: Record<string, unknown>,
  handlers: AiHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(apiPath(path), {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrfToken() },
    body: JSON.stringify(payload),
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = res.statusText;
    try {
      const data = (await res.json()) as {
        code?: string;
        message?: string;
        error?: { code?: string; message?: string };
      };
      const error = data.error ?? data;
      if (error.code) code = error.code;
      if (error.message) message = error.message;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, code, message);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("响应没有可读流");
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf("\n\n");
    while (idx >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      idx = buf.indexOf("\n\n");
      if (block.startsWith(":")) continue;
      let event = "message";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) continue;
      const data = JSON.parse(dataLines.join("\n")) as unknown;
      if (event === "meta") handlers.onMeta?.(data as Record<string, unknown>);
      else if (event === "delta") handlers.onDelta?.((data as { text: string }).text);
      else if (event === "citations") handlers.onCitations?.((data as { items: Citation[] }).items);
      else if (event === "done") handlers.onDone?.(data as never);
      else if (event === "error") handlers.onError?.(data as { code: string; message: string });
    }
  }
}

export function fmtBytes(n: number | string | null | undefined): string {
  const bytes = typeof n === "string" ? Number(n) : n;
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(
    d.getHours(),
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function anchorLabel(anchor: Record<string, unknown> | null | undefined, ordinal?: number): string {
  if (anchor && typeof anchor.pageNo === "number") return `第 ${anchor.pageNo} 页`;
  if (anchor && typeof anchor.startLine === "number") return `第 ${anchor.startLine} 行`;
  if (typeof ordinal === "number") return `第 ${ordinal + 1} 块`;
  return "来源";
}