/** OpenAI 兼容模型目录探测（设计 04 §5.10 / 计划 §5.10）。 */

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 1024 * 1024;

export class DiscoveryError extends Error {
  constructor(
    message: string,
    /** 失败时的规范化根候选（保存失败分支需要落库）。 */
    readonly canonicalCandidate?: string,
  ) {
    super(message);
    this.name = "DiscoveryError";
  }
}

export type DiscoveredModel = {
  id: string;
  contextWindow: number | null;
  modalities: string[] | null;
  meta: Record<string, unknown>;
};

export type DiscoveryResult = {
  models: DiscoveredModel[];
  canonicalBaseUrl: string;
  warnings: string[];
};

/** 去空白 → URL 校验（仅 http/https、无 query/hash、去尾斜杠）。 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new DiscoveryError("baseUrl 不能为空");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new DiscoveryError("baseUrl 不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DiscoveryError("baseUrl 仅支持 http(s)");
  }
  if (url.search || url.hash) throw new DiscoveryError("baseUrl 不允许携带 query/hash");
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

export function candidateCanonical(base: string): string {
  return /\/v1$/i.test(base) ? base : `${base}/v1`;
}

function headers(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

async function readCapped(res: Response): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > MAX_BYTES) throw new DiscoveryError("模型目录超过 1 MB");
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new DiscoveryError("模型目录超过 1 MB");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function getModels(root: string, apiKey?: string): Promise<DiscoveredModel[] | "retry"> {
  let res: Response;
  try {
    res = await fetch(`${root}/models`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
      headers: headers(apiKey),
    });
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "超时" : "连接失败";
    throw new DiscoveryError(`${root}/models ${reason}`);
  }
  if (res.status === 404 || res.status === 405) return "retry";
  if (res.status >= 300 && res.status < 400) throw new DiscoveryError(`${root}/models 不允许重定向`);
  if (!res.ok) throw new DiscoveryError(`${root}/models HTTP ${res.status}`);

  let body: unknown;
  try {
    body = JSON.parse(await readCapped(res));
  } catch (err) {
    if (err instanceof DiscoveryError) throw err;
    throw new DiscoveryError(`${root}/models 返回非 JSON`);
  }
  const data = Array.isArray(body)
    ? body
    : Array.isArray((body as { data?: unknown })?.data)
      ? (body as { data: unknown[] }).data
      : null;
  if (!data) throw new DiscoveryError(`${root}/models 目录格式无效`);
  return data.map(toModel).filter((m): m is DiscoveredModel => m !== null);
}

function toModel(raw: unknown): DiscoveredModel | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== "string" || !m.id) return null;

  const num = (v: unknown): number | null => {
    const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const contextWindow = num(m.context_window) ?? num(m.max_model_len) ?? num(m.n_ctx);

  let modalities: string[] | null = null;
  if (Array.isArray(m.modalities)) {
    modalities = m.modalities.map(String);
  } else if (m.modalities && typeof m.modalities === "object") {
    modalities = Object.entries(m.modalities as Record<string, unknown>)
      .filter(([, v]) => v === true)
      .map(([k]) => k);
  } else if ((m.meta as Record<string, unknown> | undefined)?.vision === true || m.vision === true) {
    modalities = ["vision"];
  }

  return { id: m.id, contextWindow, modalities, meta: m };
}

/**
 * 按归一化规则探测模型目录并确认 canonical 根。
 * confirm=true 时对命中的根再探一次（保存前写快照用）。
 */
export async function probeModels(
  rawBaseUrl: string,
  apiKey?: string,
  confirm = false,
): Promise<DiscoveryResult> {
  const normalized = normalizeBaseUrl(rawBaseUrl);
  const roots = /\/v1$/i.test(normalized) ? [normalized] : [`${normalized}/v1`, normalized];
  const errors: string[] = [];

  for (const root of roots) {
    let models: DiscoveredModel[] | "retry";
    try {
      models = await getModels(root, apiKey);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (models === "retry") continue;
    if (confirm) {
      const again = await getModels(root, apiKey).catch((err: unknown) => {
        errors.push(err instanceof Error ? err.message : String(err));
        return "retry" as const;
      });
      if (again === "retry") continue;
    }
    const warnings: string[] = [];
    if (models.some((m) => m.contextWindow === null && !m.modalities)) {
      warnings.push("model_capabilities_missing");
    }
    return { models, canonicalBaseUrl: root, warnings };
  }
  throw new DiscoveryError(
    `模型目录不可达：${errors[errors.length - 1] ?? "无候选根"}`,
    candidateCanonical(normalized),
  );
}

/** 保存期最小嵌入探测：单字符 input 必须返回向量。 */
export async function probeEmbeddings(
  canonicalBaseUrl: string,
  model: string,
  apiKey?: string,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${canonicalBaseUrl}/embeddings`, {
      method: "POST",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
      headers: { "content-type": "application/json", ...headers(apiKey) },
      body: JSON.stringify({ model, input: "x" }),
    });
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "超时" : "连接失败";
    throw new DiscoveryError(`/embeddings ${reason}（请检查是否缺少 /v1）`);
  }
  if (!res.ok) throw new DiscoveryError(`/embeddings HTTP ${res.status}（请检查是否缺少 /v1）`);
  const text = await readCapped(res);
  let body: { data?: { embedding?: unknown }[] };
  try {
    body = JSON.parse(text);
  } catch {
    throw new DiscoveryError("/embeddings 返回非 JSON");
  }
  const vec = body?.data?.[0]?.embedding;
  if (!Array.isArray(vec) || vec.length === 0) throw new DiscoveryError("/embeddings 未返回向量");
}