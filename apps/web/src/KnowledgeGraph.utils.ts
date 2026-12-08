import type { EvidenceTarget, KnowledgeEdge, KnowledgeNode } from "./api";

export function mergeById<T>(current: T[], incoming: T[], id: (item: T) => string): T[] {
  const byId = new Map(current.map((item) => [id(item), item]));
  for (const item of incoming) byId.set(id(item), item);
  return [...byId.values()];
}

export function edgesBetweenNodes(nodes: KnowledgeNode[], edges: KnowledgeEdge[]): KnowledgeEdge[] {
  const ids = new Set(nodes.map((node) => node.id));
  return edges.filter((edge) => ids.has(edge.src.id) && ids.has(edge.dst.id));
}

export function graphDetailKey(runId: string | null, nodeId: string): string {
  return `${runId ?? "unpublished"}:${nodeId}`;
}

export function isCurrentDetail(runId: string | null, nodeId: string, detailRunId: string | null, detailNodeId: string): boolean {
  return runId !== null && runId === detailRunId && nodeId === detailNodeId;
}

export function graphFilterKey(filter: { spaceId: string; types: string; relationTypes: string }): string {
  return JSON.stringify([filter.spaceId, filter.types, filter.relationTypes]);
}

export function radialNodeLayout(nodes: Array<{ id: string; pageCount: number }>, fixed: Array<{ id: string; x: number; y: number }> = []): Map<string, { id: string; x: number; y: number }> {
  const ordered = [...nodes].sort((a, b) => b.pageCount - a.pageCount || a.id.localeCompare(b.id));
  const gap = 44;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const positioned = ordered.map((node, index) => {
    const angle = index * goldenAngle - Math.PI / 2;
    const radius = gap * 0.62 * Math.sqrt(index + 0.5);
    return { id: node.id, x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
  });
  const fixedIds = new Set(fixed.map((point) => point.id));
  const movable = positioned.filter((point) => !fixedIds.has(point.id));
  const fixedGrid = new Map<string, Array<{ x: number; y: number }>>();
  for (const point of fixed) {
    const key = `${Math.floor(point.x / gap)},${Math.floor(point.y / gap)}`;
    const cell = fixedGrid.get(key) ?? [];
    cell.push(point);
    fixedGrid.set(key, cell);
  }
  for (let iteration = 0; iteration < 140; iteration += 1) {
    for (let i = 0; i < movable.length; i += 1) {
      for (let j = i + 1; j < movable.length; j += 1) {
        const a = movable[i]!;
        const b = movable[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distance = Math.hypot(dx, dy);
        if (distance >= gap) continue;
        const safeDistance = Math.max(0.001, distance);
        const push = (gap - safeDistance) / (2 * safeDistance);
        a.x -= dx * push; a.y -= dy * push;
        b.x += dx * push; b.y += dy * push;
      }
      if (!fixed.length) continue;
      const a = movable[i]!;
      const cellX = Math.floor(a.x / gap);
      const cellY = Math.floor(a.y / gap);
      for (let x = cellX - 1; x <= cellX + 1; x += 1) {
        for (let y = cellY - 1; y <= cellY + 1; y += 1) {
          for (const b of fixedGrid.get(`${x},${y}`) ?? []) {
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const distance = Math.hypot(dx, dy);
            if (distance >= gap) continue;
            const safeDistance = Math.max(0.001, distance);
            const push = (gap - safeDistance) / safeDistance;
            a.x -= dx * push;
            a.y -= dy * push;
          }
        }
      }
    }
  }
  const centerPoints = fixed.length ? fixed : positioned;
  const centerX = centerPoints.reduce((sum, point) => sum + point.x, 0) / Math.max(1, centerPoints.length);
  const centerY = centerPoints.reduce((sum, point) => sum + point.y, 0) / Math.max(1, centerPoints.length);
  const fixedById = new Map(fixed.map((point) => [point.id, point]));
  return new Map(positioned.map((point) => [point.id, fixedById.has(point.id)
    ? { id: point.id, x: fixedById.get(point.id)!.x, y: fixedById.get(point.id)!.y }
    : { id: point.id, x: point.x - centerX, y: point.y - centerY }]));
}

export function forceNodeLayout(
  nodes: Array<{ id: string; pageCount: number }>,
  edges: Array<{ src: { id: string }; dst: { id: string } }>,
  fixed: Array<{ id: string; x: number; y: number }> = [],
): Map<string, { id: string; x: number; y: number }> {
  const initial = radialNodeLayout(nodes);
  const points = new Map([...initial].map(([id, point]) => [id, { ...point, vx: 0, vy: 0 }]));
  const fixedById = new Map(fixed.map((point) => [point.id, point]));
  for (const [id, point] of fixedById) {
    const current = points.get(id);
    if (current) Object.assign(current, point, { vx: 0, vy: 0 });
  }
  if (nodes.length < 2 || edges.length === 0) return initial;

  const links = edges.flatMap((edge) => {
    const src = points.get(edge.src.id);
    const dst = points.get(edge.dst.id);
    return src && dst && src !== dst ? [{ src, dst }] : [];
  });
  const cellSize = 90;
  for (let iteration = 0; iteration < 120; iteration += 1) {
    const grid = new Map<string, Array<{ id: string; x: number; y: number; vx: number; vy: number }>>();
    for (const point of points.values()) {
      const key = `${Math.floor(point.x / cellSize)},${Math.floor(point.y / cellSize)}`;
      const cell = grid.get(key) ?? [];
      cell.push(point);
      grid.set(key, cell);
    }
    for (const point of points.values()) {
      if (fixedById.has(point.id)) continue;
      const cellX = Math.floor(point.x / cellSize);
      const cellY = Math.floor(point.y / cellSize);
      for (let x = cellX - 1; x <= cellX + 1; x += 1) {
        for (let y = cellY - 1; y <= cellY + 1; y += 1) {
          for (const other of grid.get(`${x},${y}`) ?? []) {
            if (other === point) continue;
            const dx = point.x - other.x;
            const dy = point.y - other.y;
            const distance = Math.max(4, Math.hypot(dx, dy));
            const strength = Math.min(2.5, 520 / (distance * distance));
            point.vx += dx / distance * strength;
            point.vy += dy / distance * strength;
          }
        }
      }
    }
    for (const { src, dst } of links) {
      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      const strength = (distance - 82) * 0.012;
      const fx = dx / distance * strength;
      const fy = dy / distance * strength;
      if (!fixedById.has(src.id)) { src.vx += fx; src.vy += fy; }
      if (!fixedById.has(dst.id)) { dst.vx -= fx; dst.vy -= fy; }
    }
    for (const point of points.values()) {
      if (fixedById.has(point.id)) continue;
      point.vx += -point.x * 0.0015;
      point.vy += -point.y * 0.0015;
      point.vx *= 0.82;
      point.vy *= 0.82;
      point.x += Math.max(-8, Math.min(8, point.vx));
      point.y += Math.max(-8, Math.min(8, point.vy));
    }
  }
  const anchors = fixed.length ? fixed : [...points.values()];
  const centerX = anchors.reduce((sum, point) => sum + point.x, 0) / Math.max(1, anchors.length);
  const centerY = anchors.reduce((sum, point) => sum + point.y, 0) / Math.max(1, anchors.length);
  return new Map([...points].map(([id, point]) => [id, fixedById.has(id)
    ? { id, x: point.x, y: point.y }
    : { id, x: point.x - centerX, y: point.y - centerY }]));
}

export function radialViewScale(points: Map<string, { x: number; y: number }>, width: number, height: number): number {
  if (!points.size || width <= 0 || height <= 0) return 1;
  const extent = Math.max(...[...points.values()].map((point) => Math.hypot(point.x, point.y))) + 80;
  return Math.max(0.2, Math.min(1, width / (2 * extent), height / (2 * extent)));
}

export function preservedNodeCount(
  dataFilterKey: string,
  currentFilter: { spaceId: string; types: string; relationTypes: string },
  current: { nodes: unknown[] } | null,
): number {
  return dataFilterKey === graphFilterKey(currentFilter) ? current?.nodes.length ?? 0 : 0;
}

function normalizeVisibleText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function inlineVisibleText(value: string): string {
  const code: string[] = [];
  const protectedText = value.replace(/`([^`]+)`/g, (_match, content: string) => {
    code.push(content);
    return `\u0000${code.length - 1}\u0000`;
  });
  return protectedText
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, url: string) => /^(?:https?:\/\/|\/|\.{1,2}\/)/i.test(url.trim()) ? "" : alt)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\\\|/g, "|")
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => code[Number(index)] ?? "");
}

export function markdownVisibleText(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }
    if (trimmed.startsWith("```")) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push(normalizeVisibleText(code.join(" ")));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) { blocks.push(inlineVisibleText(heading[2]!)); i += 1; continue; }
    if (/^>\s?/.test(trimmed)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quote.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(inlineVisibleText(quote.join(" ")));
      continue;
    }
    const separator = i + 1 < lines.length ? splitMarkdownRow(lines[i + 1] ?? "") : [];
    if (trimmed.includes("|") && separator.length > 0 && separator.every((cell) => /^:?-{2,}:?$/.test(cell.trim()))) {
      const rows = [splitMarkdownRow(trimmed)];
      i += 2;
      while (i < lines.length) {
        const current = (lines[i] ?? "").trim();
        if (!current || !current.includes("|")) break;
        rows.push(splitMarkdownRow(current));
        i += 1;
      }
      blocks.push(rows.flat().map(inlineVisibleText).join(" "));
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push(inlineVisibleText((lines[i] ?? "").trim().replace(/^[-*]\s+/, "")));
        i += 1;
      }
      blocks.push(items.join(" "));
      continue;
    }
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? "").trim())) {
        items.push(inlineVisibleText((lines[i] ?? "").trim().replace(/^\d+[.)]\s+/, "")));
        i += 1;
      }
      blocks.push(items.join(" "));
      continue;
    }
    const paragraph: string[] = [];
    while (i < lines.length) {
      const current = (lines[i] ?? "").trim();
      if (!current || /^(#{1,4}\s|```|>|[-*]\s|\d+[.)]\s)/.test(current)) break;
      paragraph.push(current);
      i += 1;
    }
    blocks.push(inlineVisibleText(paragraph.join(" ")));
  }
  return normalizeVisibleText(blocks.join(" "));
}

function splitMarkdownRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "\\" && value[i + 1] === "|") { current += "|"; i += 1; }
    else if (value[i] === "|") { cells.push(current.trim()); current = ""; }
    else current += value[i];
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const cells = splitMarkdownRow(line);
  return cells.length > 1 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function tableLineAt(lines: string[], lineNo: number): boolean {
  if (lineNo < 0 || codeLineAt(lines, lineNo) || !lines[lineNo]?.includes("|")) return false;
  let start = lineNo;
  let end = lineNo;
  while (start > 0 && lines[start - 1]?.includes("|")) start -= 1;
  while (end + 1 < lines.length && lines[end + 1]?.includes("|")) end += 1;
  return lines.slice(start, end + 1).some((line, index) => index > 0 && isTableSeparator(line));
}

function codeLineAt(lines: string[], lineNo: number): boolean {
  let fenced = false;
  for (let i = 0; i <= lineNo; i += 1) {
    if (lines[i]?.trim().startsWith("```")) fenced = !fenced;
  }
  return fenced;
}

function sourceOffsetAtCodePoint(value: string, offset: number): number {
  return Array.from(value).slice(0, Math.max(0, offset)).join("").length;
}

function occurrenceIndex(text: string, quote: string): number {
  let count = 0;
  let from = 0;
  while (from <= text.length - quote.length) {
    const found = text.indexOf(quote, from);
    if (found < 0) break;
    count += 1;
    from = found + quote.length;
  }
  return count;
}

export function markdownEvidenceSelection(markdown: string, target: EvidenceTarget, chunks?: Array<{ text: string }>): { quote: string; occurrence: number; imageAlt?: string } {
  const source = markdown.replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) { lineOffsets.push(offset); offset += line.length + 1; }
  let chunkStart = -1;
  if (chunks && Number.isInteger(target.chunkOrdinal) && target.chunkOrdinal! >= 0 && target.chunkOrdinal! < chunks.length) {
    let from = 0;
    for (let i = 0; i <= target.chunkOrdinal!; i += 1) {
      const found = source.indexOf(chunks[i]!.text, from);
      if (found < 0) break;
      if (i === target.chunkOrdinal) chunkStart = found;
      from = found + chunks[i]!.text.length;
    }
  }
  const startLine = Number(target.anchor.startLine);
  const endLine = Number(target.anchor.endLine);
  let sourceStart = -1;
  if (chunkStart >= 0) {
    const chunk = chunks![target.chunkOrdinal!]!.text;
    const localStart = Array.from(chunk).slice(0, Math.max(0, target.startOffset)).join("").length;
    const localEnd = Array.from(chunk).slice(0, Math.max(0, target.endOffset)).join("").length;
    const expected = chunkStart + localStart;
    sourceStart = source.slice(expected, chunkStart + localEnd) === target.quote ? expected : -1;
    if (sourceStart < 0) {
      const found = source.indexOf(target.quote, chunkStart);
      if (found >= 0 && found < chunkStart + chunk.length) sourceStart = found;
    }
  }
  if (sourceStart < 0 && Number.isInteger(startLine) && Number.isInteger(endLine) && startLine >= 1 && endLine >= startLine && endLine <= lines.length) {
    const chunkLines = lines.slice(startLine - 1, endLine).map((line) => line.trimEnd());
    const chunk = chunkLines.join("\n");
    const expected = sourceOffsetAtCodePoint(chunk, target.startOffset);
    let local = chunk.slice(expected, sourceOffsetAtCodePoint(chunk, target.endOffset)) === target.quote ? expected : -1;
    if (local < 0) {
      let from = 0;
      let best = Number.POSITIVE_INFINITY;
      while (from <= chunk.length - target.quote.length) {
        const found = chunk.indexOf(target.quote, from);
        if (found < 0) break;
        if (Math.abs(found - expected) < best) { best = Math.abs(found - expected); local = found; }
        from = found + 1;
      }
    }
    if (local >= 0) {
      const before = chunk.slice(0, local);
      const lineBreak = before.lastIndexOf("\n");
      sourceStart = lineOffsets[startLine - 1 + (lineBreak < 0 ? 0 : before.slice(0, lineBreak).split("\n").length)]! + (lineBreak < 0 ? local : local - lineBreak - 1);
    }
  }
  if (sourceStart < 0) {
    const expected = sourceOffsetAtCodePoint(source, target.startOffset);
    sourceStart = source.slice(expected, sourceOffsetAtCodePoint(source, target.endOffset)) === target.quote
      ? expected
      : source.indexOf(target.quote);
  }
  const rawQuote = target.quote.trim();
  const image = /^!\[([^\]]*)\]\([^)]+\)$/.exec(rawQuote);
  if (image) {
    const imageAlt = image[1]!;
    const prefix = sourceStart >= 0 ? source.slice(0, sourceStart) : "";
    const occurrence = [...prefix.matchAll(/!\[([^\]]*)\]\([^)]+\)/g)].filter((match) => match[1] === imageAlt).length;
    return { quote: imageAlt, occurrence, imageAlt };
  }
  const sourceLines = source.split("\n");
  const lineNo = sourceStart >= 0 ? source.slice(0, sourceStart).split("\n").length - 1 : -1;
  const tableQuote = sourceStart >= 0 && tableLineAt(sourceLines, lineNo);
  const codeQuote = sourceStart >= 0 && codeLineAt(sourceLines, lineNo);
  const quote = normalizeVisibleText(
    tableQuote
      ? splitMarkdownRow(rawQuote).map(inlineVisibleText).join(" ")
      : codeQuote ? rawQuote : markdownVisibleText(target.quote),
  ) || normalizeVisibleText(target.quote);
  if (!quote) return { quote: "", occurrence: 0 };
  const prefix = sourceStart >= 0 ? markdownVisibleText(source.slice(0, sourceStart)) : "";
  return { quote, occurrence: occurrenceIndex(prefix, quote) };
}

/** 节点页与自动补边页共用一把锁；reset 只使旧请求失效，不会被旧 finally 解锁新请求。 */
export class SerialPagination {
  private token: symbol | null = null;
  private generation = 0;
  private idleWaiters: Array<() => void> = [];
  busy = false;

  async waitForIdle(): Promise<void> {
    while (this.token !== null) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  private releaseIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async run<T>(task: () => Promise<T>): Promise<T | null> {
    if (this.token !== null) return null;
    const token = Symbol("pagination");
    const generation = this.generation;
    this.token = token;
    this.busy = true;
    try {
      return await task();
    } finally {
      if (this.token === token && this.generation === generation) {
        this.token = null;
        this.busy = false;
        this.releaseIdleWaiters();
      }
    }
  }

  reset(): void {
    this.generation += 1;
    this.token = null;
    this.busy = false;
    this.releaseIdleWaiters();
  }
}

export function evidenceTargetSearch(target: EvidenceTarget): string {
  const q = new URLSearchParams({
    chunkId: target.chunkId ?? "",
    anchor: JSON.stringify(target.anchor),
    quote: target.quote,
    startOffset: String(target.startOffset),
    endOffset: String(target.endOffset),
  });
  if (target.pageRevision !== undefined) q.set("pageRevision", String(target.pageRevision));
  if (target.indexVersion !== undefined) q.set("indexVersion", String(target.indexVersion));
  if (target.chunkOrdinal !== undefined && target.chunkOrdinal !== null) q.set("chunkOrdinal", String(target.chunkOrdinal));
  return q.toString();
}

export function readEvidenceTarget(search: string): EvidenceTarget | null {
  const q = new URLSearchParams(search);
  const quote = q.get("quote");
  const rawAnchor = q.get("anchor");
  if (!quote || !rawAnchor) return null;
  try {
    const anchor: unknown = JSON.parse(rawAnchor);
    const startOffset = Number(q.get("startOffset"));
    const endOffset = Number(q.get("endOffset"));
    const pageRevision = q.has("pageRevision") ? Number(q.get("pageRevision")) : undefined;
    const indexVersion = q.has("indexVersion") ? Number(q.get("indexVersion")) : undefined;
    const chunkOrdinal = q.has("chunkOrdinal") ? Number(q.get("chunkOrdinal")) : undefined;
    if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) return null;
    if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset)) return null;
    if (pageRevision !== undefined && (!Number.isInteger(pageRevision) || pageRevision < 0)) return null;
    if (indexVersion !== undefined && (!Number.isInteger(indexVersion) || indexVersion < 0)) return null;
    if (chunkOrdinal !== undefined && (!Number.isInteger(chunkOrdinal) || chunkOrdinal < 0)) return null;
    return {
      chunkId: q.get("chunkId") || null,
      anchor: anchor as Record<string, unknown>,
      quote,
      startOffset,
      endOffset,
      ...(pageRevision !== undefined ? { pageRevision } : {}),
      ...(indexVersion !== undefined ? { indexVersion } : {}),
      ...(chunkOrdinal !== undefined ? { chunkOrdinal } : {}),
    };
  } catch {
    return null;
  }
}
