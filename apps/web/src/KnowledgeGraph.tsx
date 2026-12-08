import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, type KnowledgeEdge, type KnowledgeEvidence, type KnowledgeGraphPayload, type KnowledgeNode, type KnowledgeNodeDetailPayload, type KnowledgeNodeRelationsPayload, type KnowledgeOntology, type KnowledgeOntologyRelationType, type KnowledgeOntologyType, type KnowledgeRelationsPayload, type KnowledgeStatus } from "./api";
import { useAuth } from "./auth";
import { TopBar } from "./components/TopBar";
import { edgesBetweenNodes, evidenceTargetSearch, forceNodeLayout, graphDetailKey, graphFilterKey, isCurrentDetail, mergeById, preservedNodeCount, radialViewScale, SerialPagination } from "./KnowledgeGraph.utils";

const NODE_TYPES: Record<string, { label: string; color: string }> = {
  concept: { label: "概念", color: "#8b7cf6" },
  entity: { label: "实体", color: "#38bdf8" },
  method: { label: "方法", color: "#2dd4bf" },
  component: { label: "组件", color: "#fb923c" },
  parameter: { label: "参数", color: "#facc15" },
  conclusion: { label: "结论", color: "#f472b6" },
};
const RELATIONS: Record<string, { label: string; color: string }> = {
  is_a: { label: "属于", color: "#a78bfa" },
  part_of: { label: "组成", color: "#60a5fa" },
  depends_on: { label: "依赖", color: "#fbbf24" },
  implements: { label: "实现", color: "#34d399" },
  uses: { label: "使用", color: "#22d3ee" },
  produces: { label: "产生", color: "#fb923c" },
  has_parameter: { label: "具有参数", color: "#fde047" },
  constrains: { label: "约束", color: "#f87171" },
  causes: { label: "导致", color: "#e879f9" },
  contrasts_with: { label: "对比", color: "#94a3b8" },
  applies_to: { label: "适用于", color: "#4ade80" },
};
const REVIEW_LABELS = { pending: "待确认", confirmed: "已确认", rejected: "已排除" };
const NODE_LIMIT = 120;
const FALLBACK_COLORS = ["#8b7cf6", "#38bdf8", "#2dd4bf", "#fb923c", "#facc15", "#f472b6", "#a3e635", "#fb7185"];
type GraphMode = "graph" | "split" | "workbench";
type TypeMeta = { key: string; label: string; color: string; description?: string };

function fallbackType(type: string): TypeMeta {
  const legacy = NODE_TYPES[type];
  if (legacy) return { ...legacy, key: type };
  let index = 0;
  for (const char of type) index = (index * 31 + char.charCodeAt(0)) >>> 0;
  return { key: type, label: type, color: FALLBACK_COLORS[index % FALLBACK_COLORS.length]! };
}
function nodeTypeMeta(type: string, ontology: KnowledgeOntology | null): TypeMeta {
  return ontology?.types.find((item) => item.key === type) ?? fallbackType(type);
}
function relationTypeMeta(type: string, ontology: KnowledgeOntology | null): TypeMeta {
  const legacy = RELATIONS[type];
  return ontology?.relationTypes.find((item) => item.key === type) ?? (legacy ? { ...legacy, key: type } : fallbackType(type));
}
function relationLabel(type: string, ontology: KnowledgeOntology | null): string {
  return relationTypeMeta(type, ontology).label;
}

type Point = { id: string; x: number; y: number; homeX: number; homeY: number; pinned?: boolean };
type View = { scale: number; x: number; y: number };

function hash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  return h >>> 0;
}
function rgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}
function errorText(err: unknown): string {
  return err instanceof ApiError ? `${err.code}：${err.message}` : String(err);
}
function mergeEdges(...groups: KnowledgeEdge[][]): KnowledgeEdge[] {
  return mergeById([], groups.flat(), (edge) => edge.key);
}
function isVersionError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 409 || err.message.includes("发布版本"));
}

export function KnowledgeGraph() {
  const { me } = useAuth();
  const [spaceId, setSpaceId] = useState(() => localStorage.getItem("kh.lastSpace") ?? "");
  const [relationTypes, setRelationTypes] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<GraphMode>("graph");
  const [showEdgeLabels, setShowEdgeLabels] = useState(true);
  const [fitVersion, setFitVersion] = useState(0);
  const [ontologyOpen, setOntologyOpen] = useState(false);
  const [data, setData] = useState<KnowledgeGraphPayload | null>(null);
  const [status, setStatus] = useState<KnowledgeStatus | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreLoading, setMoreLoading] = useState(false);
  const [edgeLoading, setEdgeLoading] = useState(false);
  const [nextEdgeCursor, setNextEdgeCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [legendOpen, setLegendOpen] = useState(false);
  const sequence = useRef(0);
  const pollSequence = useRef(0);
  const edgeSequence = useRef(0);
  const edgeCache = useRef(new Map<string, KnowledgeEdge>());
  const pagination = useRef(new SerialPagination());
  const filtersRef = useRef({ spaceId, types: "", relationTypes: relationTypes.join(",") });
  const dataRef = useRef<KnowledgeGraphPayload | null>(null);
  const dataFilterKey = useRef("");
  const loadedSpaceId = useRef("");
  const loadRef = useRef<(cursor?: string, preserveNodeCount?: number) => Promise<void>>(async () => undefined);
  filtersRef.current = { spaceId, types: "", relationTypes: relationTypes.join(",") };
  dataRef.current = data;

  const ontology = status?.ontology ?? status?.draftOntology ?? null;
  const degree = useMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of data?.edges ?? []) {
      if (edge.reviewStatus === "rejected") continue;
      counts.set(edge.src.id, (counts.get(edge.src.id) ?? 0) + 1);
      if (edge.dst.id !== edge.src.id) counts.set(edge.dst.id, (counts.get(edge.dst.id) ?? 0) + 1);
    }
    return counts;
  }, [data?.edges]);
  const visibleData = useMemo(() => {
    if (!data) return null;
    const needle = query.trim().toLocaleLowerCase();
    const nodes = needle ? data.nodes.filter((node) => `${node.name} ${node.sense} ${node.type}`.toLocaleLowerCase().includes(needle)) : data.nodes;
    const edges = data.edges.filter((edge) => edge.reviewStatus !== "rejected");
    return { ...data, nodes, edges: edgesBetweenNodes(nodes, edges) };
  }, [data, query]);
  const selected = visibleData?.nodes.find((n) => n.id === selectedId) ?? null;
  const selectedEdge = visibleData?.edges.find((edge) => edge.key === selectedEdgeKey) ?? null;
  const canEdit = !!me && (me.user.isSystemAdmin || ["admin", "editor"].includes(me.spaces.find((s) => s.id === spaceId)?.myRole ?? ""));

  const loadEdges = async (runId: string, cursor?: string, base?: KnowledgeGraphPayload) => {
    await pagination.current.waitForIdle();
    const filter = filtersRef.current;
    if (!base && dataRef.current?.runId !== runId) return;
    let reload = false;
    await pagination.current.run(async () => {
      const seq = ++edgeSequence.current;
      if ((!base && dataRef.current?.runId !== runId) || graphFilterKey(filtersRef.current) !== graphFilterKey(filter)) return;
      setEdgeLoading(true);
      try {
        const q = new URLSearchParams({ limit: "500", expectedRunId: runId });
        if (cursor) q.set("cursor", cursor);
        if (filter.relationTypes) q.set("relationTypes", filter.relationTypes);
        const result = await api<KnowledgeRelationsPayload>(`/knowledge/spaces/${filter.spaceId}/relations?${q}`);
        if (seq !== edgeSequence.current || graphFilterKey(filtersRef.current) !== graphFilterKey(filter) || (!base && dataRef.current?.runId !== runId)) return;
        if (result.runId !== runId) { reload = true; return; }
        for (const edge of result.items) edgeCache.current.set(edge.key, edge);
        setData((prev) => {
          const current = prev?.runId === runId ? prev : base;
          return current ? {
            ...current,
            edges: edgesBetweenNodes(current.nodes, mergeEdges(current.edges, result.items)),
          } : prev;
        });
        setNextEdgeCursor(result.nextCursor);
        setError("");
      } catch (err) {
        if (seq !== edgeSequence.current || graphFilterKey(filtersRef.current) !== graphFilterKey(filter)) return;
        if (isVersionError(err)) reload = true;
        else setError(errorText(err));
      } finally {
        if (seq === edgeSequence.current) setEdgeLoading(false);
      }
    });
    if (reload) await loadRef.current();
  };
  const load = async (cursor?: string, preserveNodeCount = 0, strict = false) => {
    if (!filtersRef.current.spaceId) return;
    const initial = !cursor;
    if (!initial && pagination.current.busy) return;
    const filter = { ...filtersRef.current };
    const filterKey = graphFilterKey(filter);
    const seq = ++sequence.current;
    ++edgeSequence.current;
    setSelectedId(null);
    let reload = false;
    let initialRunId: string | null = null;
    let initialData: KnowledgeGraphPayload | null = null;
    if (initial) {
      pagination.current.reset();
      setNextEdgeCursor(null);
      edgeCache.current.clear();
      if (loadedSpaceId.current !== filter.spaceId) setData(null);
      setEdgeLoading(false);
      setMoreLoading(false);
      setError("");
    }
    initial ? setLoading(true) : setMoreLoading(true);
    const fetchPages = async () => {
      try {
        let pageCursor: string | null | undefined = cursor;
        let graph: KnowledgeGraphPayload | null = null;
        let firstRunId: string | null | undefined;
        let state: KnowledgeStatus | null = null;
        let nodes: KnowledgeNode[] = initial ? [] : (dataRef.current?.nodes ?? []);
        let edges: KnowledgeEdge[] = initial ? [] : (dataRef.current?.edges ?? []);
        do {
          const q = new URLSearchParams({ limit: String(Math.min(200, Math.max(NODE_LIMIT, preserveNodeCount))) });
          if (pageCursor) q.set("cursor", pageCursor);
          if (filter.types) q.set("types", filter.types);
          if (filter.relationTypes) q.set("relationTypes", filter.relationTypes);
          const request = api<KnowledgeGraphPayload>(`/knowledge/spaces/${filter.spaceId}/graph?${q}`);
          const statusRequest: Promise<KnowledgeStatus> = state ? Promise.resolve(state) : api<KnowledgeStatus>(`/knowledge/spaces/${filter.spaceId}/status`);
          const [page, pageState] = await Promise.all([request, statusRequest]);
          if (seq !== sequence.current) return;
          graph = page;
          firstRunId ??= page.runId;
          state = pageState;
          if (state.activeRunId !== page.runId || page.runId !== firstRunId || (!initial && dataRef.current?.runId !== page.runId)) {
            reload = true;
            return;
          }
          nodes = mergeById(nodes, page.nodes, (node) => node.id);
          edges = mergeEdges(edges, page.edges);
          pageCursor = page.nextCursor;
        } while (preserveNodeCount > nodes.length && pageCursor);
        if (!graph || !state || seq !== sequence.current) return;
        const payload = { ...graph, nodes, edges: edgesBetweenNodes(nodes, mergeEdges(edges, [...edgeCache.current.values()])) };
        loadedSpaceId.current = filter.spaceId;
        setData(payload);
        dataFilterKey.current = filterKey;
        setStatus(state);
        setError("");
        if (initial && graph.edgesTruncated) {
          initialRunId = graph.runId;
          initialData = payload;
        }
      } catch (err) {
        if (seq !== sequence.current) return;
        if (isVersionError(err)) reload = true;
        else {
          setError(errorText(err));
          if (strict) throw err;
        }
      } finally {
        if (seq === sequence.current) {
          setLoading(false);
          setMoreLoading(false);
        }
      }
    };
    if (initial) await fetchPages();
    else await pagination.current.run(fetchPages);
    if (initialRunId && initialData && seq === sequence.current) await loadEdges(initialRunId, undefined, initialData);
    if (reload) await load(undefined, 0, strict);
  };
  loadRef.current = load;

  useEffect(() => {
    if (!me) return;
    const available = me.spaces.filter((s) => !s.archivedAt);
    if (spaceId && !available.some((s) => s.id === spaceId)) {
      setSpaceId(available[0]?.id ?? "");
      return;
    }
    if (!spaceId && available.length === 1) setSpaceId(available[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  useEffect(() => {
    if (!spaceId) {
      setData(null);
      setStatus(null);
      return;
    }
    setSelectedId(null);
    ++pollSequence.current;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, relationTypes.join(",")]);

  useEffect(() => {
    if (!spaceId) return;
    let live = true;
    let polling = false;
    const poll = async () => {
      if (polling || document.hidden) return;
      polling = true;
      const seq = ++pollSequence.current;
      const requestedSpaceId = filtersRef.current.spaceId;
      const requestedFilterKey = graphFilterKey(filtersRef.current);
      try {
        const state = await api<KnowledgeStatus>(`/knowledge/spaces/${requestedSpaceId}/status`);
        if (!live || seq !== pollSequence.current || graphFilterKey(filtersRef.current) !== requestedFilterKey) return;
        setStatus(state);
        const current = dataRef.current;
        if (!current) return;
        const preserve = preservedNodeCount(dataFilterKey.current, filtersRef.current, current);
        if (state.activeRunId !== current.runId) await loadRef.current(undefined, preserve);
      } catch (err) {
        if (live && seq === pollSequence.current && graphFilterKey(filtersRef.current) === requestedFilterKey) setError(errorText(err));
      } finally {
        if (seq === pollSequence.current) polling = false;
      }
    };
    const tick = () => { if (!document.hidden) void poll(); };
    const timer = window.setInterval(tick, 5000);
    document.addEventListener("visibilitychange", tick);
    return () => { live = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [spaceId, relationTypes.join(",")]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const build = async (full: boolean) => {
    setNotice(full ? "正在创建全量构建…" : "正在检查变更并创建增量构建…");
    try {
      const result = await api<{ runId: string }>(`/knowledge/spaces/${spaceId}/build`, {
        method: "POST",
        body: full ? { full: true } : {},
      });
      setNotice(`构建已入队：${result.runId}`);
      await load();
    } catch (err) {
      setNotice(errorText(err));
    }
  };

  const rollback = async () => {
    try {
      const runs = await api<{ items: Array<{ id: string; status: string }> }>(`/knowledge/spaces/${spaceId}/runs?limit=100`);
      const target = runs.items.find((run) => run.id !== status?.activeRunId && ["published", "superseded"].includes(run.status));
      if (!target) throw new Error("没有可回滚的历史版本");
      await api(`/knowledge/spaces/${spaceId}/rollback`, { method: "POST", body: { runId: target.id, expectedRunId: status?.activeRunId } });
      setNotice(`已回滚到 ${target.id}`);
      await load();
    } catch (err) { setNotice(errorText(err)); }
  };

  return (
    <div className="kg-root">
      <TopBar mode="workbench" />
      <div className="kg-toolbar">
        <label className="field-inline">
          <span>空间</span>
          <select value={spaceId} onChange={(e) => {
            setSelectedId(null);
            setSpaceId(e.target.value);
            localStorage.setItem("kh.lastSpace", e.target.value);
          }}>
            <option value="">请选择空间</option>
            {(me?.spaces ?? []).filter((s) => !s.archivedAt).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="kg-search">
          <span>搜索</span>
          <input value={query} onChange={(e) => { setQuery(e.target.value); setSelectedId(null); setSelectedEdgeKey(null); }} placeholder="名称、义项或类型" />
        </label>
        <div className="kg-modes" aria-label="图谱视图">
          {(["graph", "split", "workbench"] as const).map((value) => <button key={value} className={`btn btn-sm ${mode === value ? "active" : ""}`} onClick={() => setMode(value)}>{({ graph: "Graph", split: "Split", workbench: "Workbench" })[value]}</button>)}
        </div>
        <label className="kg-check"><input type="checkbox" checked={showEdgeLabels} onChange={(e) => setShowEdgeLabels(e.target.checked)} />Show Edge Labels</label>
        <button className="btn btn-sm" onClick={() => void load()} disabled={loading || !spaceId}>{loading ? "载入中…" : "Refresh"}</button>
        <button className="btn btn-sm" onClick={() => setFitVersion((v) => v + 1)} disabled={!data}>Fit View</button>
        <button className="btn btn-sm" onClick={() => setOntologyOpen(true)} disabled={!canEdit || !spaceId}>Ontology</button>
        {canEdit && <button className="btn btn-sm" onClick={() => void build(false)} disabled={!!status?.running}>增量构建</button>}
        {canEdit && <button className="btn btn-sm" onClick={() => void build(true)} disabled={!!status?.running}>全量构建</button>}
        <button className="btn btn-sm" onClick={() => void rollback()} disabled={!canEdit || !status?.activeRunId}>回滚</button>
        <span className="spacer" />
        <Link className="btn btn-ghost btn-sm" to="/graph">文档关联图谱</Link>
        <span className="hint">{visibleData ? `${visibleData!.nodes.length}/${visibleData.totalNodes} 个知识点 · ${visibleData!.edges.length}/${visibleData.totalEdges} 条关系` : "证据驱动的知识网络"}</span>
      </div>
      <div className="kg-subbar">
        <span>{status?.running ? `构建中：${status.running.status}` : status?.active ? `已发布版本：${new Date(status.active.createdAt).toLocaleString("zh-CN")}` : "尚未发布知识点图谱"}</span>
        {!!status?.dirtyPages && <span className="badge badge-soft">{status.dirtyPages} 页待更新</span>}
        <span className="kg-encoding">颜色＝类型 · 粗细＝置信度 · 虚线＝待确认 · 箭头＝方向</span>
      </div>
      {notice && <div className="kg-notice">{notice}</div>}
      {!spaceId ? <div className="empty">请选择一个空间，查看其中的具体知识点及证据关系。</div> :
        error ? <div className="empty kg-error">{error}<button className="btn btn-sm" onClick={() => void load()}>重试</button></div> :
          !data ? <div className="empty">正在载入知识点图谱…</div> :
            data.nodes.length === 0 ? <div className="empty">当前空间还没有可显示的知识点。编辑文档并完成索引后，可执行增量构建。</div> :
              <div className={`kg-stage kg-mode-${mode}`}>
                {mode === "workbench" ? <KnowledgeWorkbench data={visibleData!} ontology={ontology} selectedId={selectedId} selectedEdgeKey={selectedEdgeKey} onSelect={(id) => { setSelectedId(id); setSelectedEdgeKey(null); }} onSelectEdge={(key) => { setSelectedEdgeKey(key); setSelectedId(null); }} /> :
                  <KnowledgeCanvas data={visibleData!} ontology={ontology} degree={degree} showEdgeLabels={showEdgeLabels} fitVersion={fitVersion} layoutKey={`${data.runId}:${query}`} selectedId={selectedId} selectedEdgeKey={selectedEdgeKey} onSelect={(id) => { setSelectedId(id); setSelectedEdgeKey(null); }} onSelectEdge={(key) => { setSelectedEdgeKey(key); setSelectedId(null); }} />}
                <button className="kg-legend-toggle btn btn-sm" onClick={() => setLegendOpen((v) => !v)}>图例</button>
                <div className={`kg-legend ${legendOpen ? "on" : ""}`}>
                  <strong>知识点类型</strong>
                  {(ontology?.types.length ? ontology.types : [...new Set(visibleData!.nodes.map((node) => node.type))].map((type) => nodeTypeMeta(type, null))).map((value) => <span key={value.key}><i style={{ background: value.color }} />{value.label}</span>)}
                  <strong>关系类型</strong>
                  {(ontology?.relationTypes.length ? ontology.relationTypes : [...new Set(visibleData!.edges.map((edge) => edge.type))].map((type) => relationTypeMeta(type, null))).map((value) => <label key={value.key}><input type="checkbox" checked={relationTypes.includes(value.key)} onChange={(e) => { setSelectedId(null); setRelationTypes((prev) => e.target.checked ? [...prev, value.key] : prev.filter((v) => v !== value.key)); }} /><i style={{ background: value.color }} />{value.label}</label>)}
                </div>
                <div className="kg-pagination">
                  {data.nextCursor && <button className="btn btn-sm" disabled={loading || moreLoading || edgeLoading} onClick={() => void load(data.nextCursor!)}>{moreLoading ? "载入中…" : "加载更多知识点"}</button>}
                  {nextEdgeCursor && data.runId && <button className="btn btn-sm" disabled={loading || moreLoading || edgeLoading} onClick={() => void loadEdges(data.runId!, nextEdgeCursor)}>{edgeLoading ? "载入中…" : "加载更多关系"}</button>}
                </div>
                {(selected || selectedEdge) && <div className="kg-detail-slot">
                  {selected && data.runId && <NodeDetail key={graphDetailKey(data.runId, selected.id)} runId={data.runId} node={selected} ontology={ontology} canEdit={!!canEdit} onClose={() => setSelectedId(null)} onSelectEdge={(key) => { setSelectedEdgeKey(key); setSelectedId(null); }} onReview={async (reviewStatus) => {
                    try {
                      await api(`/knowledge/nodes/${selected.id}/review`, { method: "POST", body: { status: reviewStatus, expectedRunId: data.runId } });
                      setNotice(`知识点已设为${REVIEW_LABELS[reviewStatus]}`);
                      await load();
                    } catch (err) { setNotice(errorText(err)); }
                  }} />}
                  {selectedEdge && <EdgeDetail key={selectedEdge.key} edge={selectedEdge} ontology={ontology} canEdit={!!canEdit} onClose={() => setSelectedEdgeKey(null)} onReview={async (reviewStatus) => {
                    try {
                      await api(`/knowledge/relations/${selectedEdge.key}/review`, { method: "POST", body: { status: reviewStatus, expectedRunId: data.runId } });
                      setNotice(`关系已设为${REVIEW_LABELS[reviewStatus]}`);
                      await load();
                    } catch (err) { setNotice(errorText(err)); }
                  }} />}
                </div>}
              </div>}
      {ontologyOpen && <OntologyEditor spaceId={spaceId} ontology={status?.draftOntology ?? status?.ontology ?? null} onClose={() => setOntologyOpen(false)} onSaved={async (close = true) => { await load(undefined, 0, true); if (close) setOntologyOpen(false); }} />}
    </div>
  );
}

function KnowledgeCanvas({ data, ontology, degree, showEdgeLabels, fitVersion, layoutKey, selectedId, selectedEdgeKey, onSelect, onSelectEdge }: {
  data: KnowledgeGraphPayload;
  ontology: KnowledgeOntology | null;
  degree: Map<string, number>;
  showEdgeLabels: boolean;
  fitVersion: number;
  layoutKey: string;
  selectedId: string | null;
  selectedEdgeKey: string | null;
  onSelect: (id: string | null) => void;
  onSelectEdge: (key: string | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const points = useRef(new Map<string, Point>());
  const layoutRun = useRef<string | null>(null);
  const layoutFilter = useRef<string | null>(null);
  const view = useRef<View>({ scale: 1, x: 0, y: 0 });
  const selectedRef = useRef(selectedId);
  const selectedEdgeRef = useRef(selectedEdgeKey);
  const hoverRef = useRef<string | null>(null);
  const selectRef = useRef(onSelect);
  const selectEdgeRef = useRef(onSelectEdge);
  const invalidateRef = useRef<() => void>(() => undefined);
  const dragRef = useRef<{ mode: "pan" | "node"; id?: string; x: number; y: number; moved: boolean } | null>(null);
  selectedRef.current = selectedId;
  selectedEdgeRef.current = selectedEdgeKey;
  selectRef.current = onSelect;
  selectEdgeRef.current = onSelectEdge;
  useEffect(() => { invalidateRef.current(); }, [selectedId, selectedEdgeKey]);

  useEffect(() => {
    const runChanged = layoutRun.current !== data.runId;
    const filterChanged = layoutFilter.current !== layoutKey;
    if (runChanged) {
      points.current.clear();
      view.current = { scale: 1, x: 0, y: 0 };
      layoutRun.current = data.runId;
    }
    const visibleIds = new Set(data.nodes.map((node) => node.id));
    const map = points.current;
    const needsLayout = runChanged || filterChanged || data.nodes.some((node) => !map.has(node.id));
    const fixed = runChanged ? [] : filterChanged ? [...map.values()].filter((point) => point.pinned && visibleIds.has(point.id)) : [...map.values()].filter((point) => visibleIds.has(point.id));
    const target = needsLayout ? forceNodeLayout(data.nodes, data.edges, fixed) : null;
    for (const node of data.nodes) {
      const position = target?.get(node.id);
      const current = map.get(node.id);
      if (!current && position) map.set(node.id, { ...position, homeX: position.x, homeY: position.y });
      else if (current && position && !current.pinned) {
        current.x = position.x;
        current.y = position.y;
        current.homeX = position.x;
        current.homeY = position.y;
      }
    }
    if (needsLayout) {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (rect) view.current.scale = radialViewScale(new Map([...map].filter(([id]) => visibleIds.has(id))), rect.width, rect.height);
    }
    layoutFilter.current = layoutKey;
    invalidateRef.current();
  }, [data.runId, data.nodes, data.edges, layoutKey, fitVersion]);

  useEffect(() => {
    if (!fitVersion) return;
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    view.current.scale = radialViewScale(new Map(points.current), rect.width, rect.height);
    view.current.x = 0;
    view.current.y = 0;
    invalidateRef.current();
  }, [fitVersion]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let frame = 0;
    let lastPaint = 0;
    let width = 0;
    let height = 0;
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = motionQuery.matches;
    const invalidate = () => {
      if (!reducedMotion) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame((time) => draw(time));
    };
    const motionChanged = () => {
      reducedMotion = motionQuery.matches;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame((time) => draw(time));
    };
    const themeObserver = new MutationObserver(invalidate);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    motionQuery.addEventListener("change", motionChanged);
    invalidateRef.current = invalidate;
    const byId = new Map(data.nodes.map((n) => [n.id, n]));
    const edges = data.edges.filter((e) => points.current.has(e.src.id) && points.current.has(e.dst.id));
    const sprites = new Map<string, HTMLCanvasElement>();
    const coreSprites = new Map<string, HTMLCanvasElement>();
    const sprite = (hex: string) => {
      const cached = sprites.get(hex);
      if (cached) return cached;
      const image = document.createElement("canvas");
      image.width = image.height = 128;
      const c = image.getContext("2d")!;
      const g = c.createRadialGradient(64, 64, 3, 64, 64, 64);
      g.addColorStop(0, rgba(hex, 0.8));
      g.addColorStop(0.3, rgba(hex, 0.38));
      g.addColorStop(1, rgba(hex, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, 128, 128);
      sprites.set(hex, image);
      return image;
    };
    const coreSprite = (hex: string) => {
      const cached = coreSprites.get(hex);
      if (cached) return cached;
      const image = document.createElement("canvas");
      image.width = image.height = 64;
      const c = image.getContext("2d")!;
      const g = c.createRadialGradient(20, 18, 1, 32, 32, 32);
      g.addColorStop(0, "#ffffff");
      g.addColorStop(0.22, hex);
      g.addColorStop(1, rgba(hex, 0.62));
      c.fillStyle = g;
      c.beginPath();
      c.arc(32, 32, 32, 0, Math.PI * 2);
      c.fill();
      coreSprites.set(hex, image);
      return image;
    };
    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      width = rect.width;
      height = rect.height;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      invalidate();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    const toScreen = (x: number, y: number) => ({ x: x * view.current.scale + width / 2 + view.current.x, y: y * view.current.scale + height / 2 + view.current.y });
    const toWorld = (x: number, y: number) => ({ x: (x - width / 2 - view.current.x) / view.current.scale, y: (y - height / 2 - view.current.y) / view.current.scale });
    const hit = (x: number, y: number) => {
      let best: string | null = null;
      let distance = 28;
      for (const p of points.current.values()) {
        const s = toScreen(p.x, p.y);
        if (s.x < -40 || s.y < -40 || s.x > width + 40 || s.y > height + 40) continue;
        const d = Math.hypot(s.x - x, s.y - y);
        if (d < distance) { best = p.id; distance = d; }
      }
      return best;
    };
    const hitEdge = (x: number, y: number) => {
      let best: string | null = null;
      let distance = 8;
      for (const edge of edges) {
        const a = toScreen(points.current.get(edge.src.id)!.x, points.current.get(edge.src.id)!.y);
        const b = toScreen(points.current.get(edge.dst.id)!.x, points.current.get(edge.dst.id)!.y);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const length = Math.hypot(dx, dy);
        if (length < 1) continue;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (length * length)));
        const d = Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
        if (d < distance) { best = edge.key; distance = d; }
      }
      return best;
    };
    const draw = (time: number) => {
      if (time - lastPaint < 32) {
        frame = requestAnimationFrame(draw);
        return;
      }
      lastPaint = time;
      const dark = document.documentElement.dataset.theme === "dark";
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = dark ? "#07111f" : "#f3f7fc";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = dark ? "rgba(148,163,184,.09)" : "rgba(71,85,105,.10)";
      for (let x = 16; x < width; x += 28) for (let y = 16; y < height; y += 28) ctx.fillRect(x, y, 1, 1);
      for (const edge of edges) {
        const a = points.current.get(edge.src.id)!;
        const b = points.current.get(edge.dst.id)!;
        const sa = toScreen(a.x, a.y);
        const sb = toScreen(b.x, b.y);
        if (Math.max(sa.x, sb.x) < -60 || Math.min(sa.x, sb.x) > width + 60
          || Math.max(sa.y, sb.y) < -60 || Math.min(sa.y, sb.y) > height + 60) continue;
        const bend = ((hash(edge.key) % 21) - 10) * 0.35;
        const mx = (sa.x + sb.x) / 2 - (sb.y - sa.y) * bend / Math.max(1, Math.hypot(sb.x - sa.x, sb.y - sa.y));
        const my = (sa.y + sb.y) / 2 + (sb.x - sa.x) * bend / Math.max(1, Math.hypot(sb.x - sa.x, sb.y - sa.y));
        const color = relationTypeMeta(edge.type, ontology).color;
        const selectedEdge = edge.key === selectedEdgeRef.current;
        ctx.strokeStyle = rgba(color, selectedEdge ? 1 : edge.reviewStatus === "confirmed" ? 0.9 : 0.56);
        ctx.lineWidth = Math.max(0.8, edge.confidence * 3.2 + (selectedEdge ? 1.5 : 0)) * Math.min(1.5, view.current.scale);
        ctx.setLineDash(edge.reviewStatus === "confirmed" ? [] : [6, 5]);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.quadraticCurveTo(mx, my, sb.x, sb.y);
        ctx.stroke();
        ctx.setLineDash([]);
        if (showEdgeLabels) {
          ctx.font = "11px system-ui";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const label = relationLabel(edge.type, ontology);
          const textWidth = ctx.measureText(label).width;
          ctx.fillStyle = dark ? "rgba(7,17,31,.82)" : "rgba(243,247,252,.86)";
          ctx.fillRect(mx - textWidth / 2 - 4, my - 8, textWidth + 8, 16);
          ctx.fillStyle = rgba(color, selectedEdge ? 1 : 0.9);
          ctx.fillText(label, mx, my);
        }
        if (edge.directed !== false) {
          const angle = Math.atan2(sb.y - my, sb.x - mx);
          const size = 6 + edge.confidence * 3;
          ctx.fillStyle = rgba(color, 0.9);
          ctx.beginPath();
          ctx.moveTo(sb.x, sb.y);
          ctx.lineTo(sb.x - Math.cos(angle - 0.48) * size, sb.y - Math.sin(angle - 0.48) * size);
          ctx.lineTo(sb.x - Math.cos(angle + 0.48) * size, sb.y - Math.sin(angle + 0.48) * size);
          ctx.closePath();
          ctx.fill();
        }
      }
      const pulse = reducedMotion ? 0.5 : (Math.sin(time / 1800) + 1) / 2;
      for (const node of data.nodes) {
        const p = points.current.get(node.id)!;
        const s = toScreen(p.x, p.y);
        if (s.x < -100 || s.y < -100 || s.x > width + 100 || s.y > height + 100) continue;
        const meta = nodeTypeMeta(node.type, ontology);
        const active = node.id === selectedRef.current;
        const hovered = node.id === hoverRef.current;
        const evidenceSize = 7 + Math.sqrt(node.pageCount) * 2.2;
        const degreeSize = Math.sqrt(degree.get(node.id) ?? 0) * 1.1;
        const r = Math.min(21, evidenceSize + degreeSize) * (active ? 1.35 : hovered ? 1.2 : 1) * Math.min(1.25, Math.max(0.65, view.current.scale));
        const image = sprite(meta.color);
        const glow = r * (active ? 5.5 : 3.5) * (0.88 + pulse * 0.12);
        ctx.globalAlpha = active ? 0.85 : 0.45 + pulse * 0.12;
        ctx.drawImage(image, s.x - glow, s.y - glow, glow * 2, glow * 2);
        ctx.globalAlpha = 1;
        ctx.drawImage(coreSprite(meta.color), s.x - r, s.y - r, r * 2, r * 2);
        if (node.reviewStatus === "confirmed") {
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        if (active || hovered || view.current.scale > 1.25) {
          ctx.font = `${active ? 600 : 500} 12px system-ui`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillStyle = dark ? "#e2e8f0" : "#172033";
          ctx.shadowColor = dark ? "#07111f" : "#ffffff";
          ctx.shadowBlur = 4;
          ctx.fillText(node.name.length > 16 ? `${node.name.slice(0, 15)}…` : node.name, s.x, s.y + r + 7);
          ctx.shadowBlur = 0;
        }
      }
      if (!reducedMotion) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    const pointerDown = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const id = hit(x, y);
      dragRef.current = { mode: id ? "node" : "pan", id: id ?? undefined, x, y, moved: false };
      canvas.setPointerCapture(e.pointerId);
    };
    const pointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const drag = dragRef.current;
      if (!drag) {
        hoverRef.current = hit(x, y);
        canvas.style.cursor = hoverRef.current ? "pointer" : "grab";
        invalidate();
        return;
      }
      const dx = x - drag.x;
      const dy = y - drag.y;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      if (drag.mode === "node" && drag.id) {
        const p = points.current.get(drag.id);
        const world = toWorld(x, y);
        if (p) { p.x = world.x; p.y = world.y; p.pinned = drag.moved; }
      } else {
        view.current.x += dx;
        view.current.y += dy;
      }
      drag.x = x;
      drag.y = y;
      invalidate();
    };
    const pointerUp = (e: PointerEvent) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (!drag?.moved) {
        if (drag?.id) { selectEdgeRef.current(null); selectRef.current(drag.id); }
        else {
          const rect = canvas.getBoundingClientRect();
          const edgeKey = hitEdge(e.clientX - rect.left, e.clientY - rect.top);
          selectRef.current(null);
          selectEdgeRef.current(edgeKey);
        }
      }
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const before = toWorld(x, y);
      view.current.scale = Math.min(3, Math.max(0.2, view.current.scale * Math.exp(-e.deltaY * 0.001)));
      const after = toWorld(x, y);
      view.current.x += (after.x - before.x) * view.current.scale;
      view.current.y += (after.y - before.y) * view.current.scale;
      invalidate();
    };
    const doubleClick = () => {
      const rect = wrap.getBoundingClientRect();
      view.current = { scale: radialViewScale(new Map(points.current), rect.width, rect.height), x: 0, y: 0 };
      invalidate();
    };
    const keyDown = (e: KeyboardEvent) => {
      if (!data.nodes.length) return;
      const currentIndex = data.nodes.findIndex((node) => node.id === selectedRef.current);
      let index = currentIndex;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") index = currentIndex < 0 ? 0 : (currentIndex + 1) % data.nodes.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") index = currentIndex < 0 ? data.nodes.length - 1 : (currentIndex - 1 + data.nodes.length) % data.nodes.length;
      else if (e.key === "Home") index = 0;
      else if (e.key === "End") index = data.nodes.length - 1;
      else if (e.key === "Escape") { e.preventDefault(); selectedRef.current = null; selectRef.current(null); selectEdgeRef.current(null); return; }
      else if (e.key === "Enter" || e.key === " ") index = currentIndex < 0 ? 0 : currentIndex;
      else return;
      e.preventDefault();
      const id = data.nodes[index]!.id;
      selectedRef.current = id;
      selectRef.current(id);
    };
    canvas.addEventListener("pointerdown", pointerDown);
    canvas.addEventListener("pointermove", pointerMove);
    canvas.addEventListener("pointerup", pointerUp);
    canvas.addEventListener("pointercancel", pointerUp);
    canvas.addEventListener("pointerleave", () => { hoverRef.current = null; invalidate(); });
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("dblclick", doubleClick);
    canvas.addEventListener("keydown", keyDown);
    return () => {
      observer.disconnect();
      themeObserver.disconnect();
      motionQuery.removeEventListener("change", motionChanged);
      cancelAnimationFrame(frame);
      canvas.removeEventListener("pointerdown", pointerDown);
      canvas.removeEventListener("pointermove", pointerMove);
      canvas.removeEventListener("pointerup", pointerUp);
      canvas.removeEventListener("pointercancel", pointerUp);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("dblclick", doubleClick);
      canvas.removeEventListener("keydown", keyDown);
    };
  }, [data, ontology, showEdgeLabels, degree]);

  const selectedName = data.nodes.find((node) => node.id === selectedId)?.name;
  return <div className="kg-canvas-wrap" ref={wrapRef}><canvas ref={canvasRef} role="application" aria-label={`知识点关系图。方向键选择节点，回车或空格打开，Escape 取消；可拖动、平移、滚轮缩放，双击复位。${selectedName ? ` 当前节点：${selectedName}` : ""}`} aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Home End Enter Space Escape" tabIndex={0} /></div>;
}

function NodeDetail({ runId, node, ontology, canEdit, onClose, onSelectEdge, onReview }: {
  runId: string;
  node: KnowledgeNode;
  ontology: KnowledgeOntology | null;
  canEdit: boolean;
  onClose: () => void;
  onSelectEdge: (key: string) => void;
  onReview: (status: "pending" | "confirmed" | "rejected") => Promise<void>;
}) {
  const nav = useNavigate();
  const [evidence, setEvidence] = useState<KnowledgeEvidence[]>([]);
  const [relations, setRelations] = useState<KnowledgeEdge[]>([]);
  const [nextEvidenceCursor, setNextEvidenceCursor] = useState<string | null>(null);
  const [nextRelationCursor, setNextRelationCursor] = useState<string | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const [relationLoading, setRelationLoading] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const busy = useRef(false);
  const detailQuery = (cursor?: string) => {
    const q = new URLSearchParams({ limit: "50", expectedRunId: runId });
    if (cursor) q.set("cursor", cursor);
    return q.toString();
  };
  useEffect(() => {
    alive.current = true;
    busy.current = false;
    setEvidence([]);
    setRelations([]);
    setNextEvidenceCursor(null);
    setNextRelationCursor(null);
    setError("");
    setInitialLoading(true);
    Promise.all([
      api<KnowledgeNodeDetailPayload>(`/knowledge/nodes/${node.id}?${detailQuery()}`),
      api<KnowledgeNodeRelationsPayload>(`/knowledge/nodes/${node.id}/relations?${detailQuery()}`),
    ]).then(([detail, related]) => {
      if (!alive.current) return;
      if (!isCurrentDetail(runId, node.id, detail.runId, detail.node.id) || related.runId !== runId) {
        setError("发布版本已变化，请关闭并刷新图谱后重试。");
        return;
      }
      setEvidence(detail.evidence);
      setRelations(related.items);
      setNextEvidenceCursor(detail.nextCursor);
      setNextRelationCursor(related.nextCursor);
    }).catch((err) => { if (alive.current) setError(errorText(err)); })
      .finally(() => { if (alive.current) setInitialLoading(false); });
    return () => { alive.current = false; };
    // key 同时绑定 runId + node.id，版本切换会重新挂载并清空全部详情状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, node.id]);
  const loadMore = async (kind: "evidence" | "relations", cursor: string) => {
    if (busy.current || !alive.current) return;
    busy.current = true;
    kind === "evidence" ? setEvidenceLoading(true) : setRelationLoading(true);
    try {
      const path = kind === "evidence" ? `/knowledge/nodes/${node.id}?${detailQuery(cursor)}` : `/knowledge/nodes/${node.id}/relations?${detailQuery(cursor)}`;
      if (kind === "evidence") {
        const result = await api<KnowledgeNodeDetailPayload>(path);
        if (!alive.current) return;
        if (!isCurrentDetail(runId, node.id, result.runId, result.node.id)) throw new ApiError(409, "STALE_DETAIL", "发布版本已变化，请刷新图谱");
        setEvidence((prev) => mergeById(prev, result.evidence, (item) => item.id));
        setNextEvidenceCursor(result.nextCursor);
      } else {
        const result = await api<KnowledgeNodeRelationsPayload>(path);
        if (!alive.current) return;
        if (result.runId !== runId) throw new ApiError(409, "STALE_DETAIL", "发布版本已变化，请刷新图谱");
        setRelations((prev) => mergeById(prev, result.items, (item) => item.key));
        setNextRelationCursor(result.nextCursor);
      }
      setError("");
    } catch (err) {
      if (alive.current) setError(errorText(err));
    } finally {
      kind === "evidence" ? setEvidenceLoading(false) : setRelationLoading(false);
      busy.current = false;
    }
  };
  const openEvidence = (item: KnowledgeEvidence | KnowledgeEdge["evidence"]) => {
    nav(`/pages/${item.pageId}?${evidenceTargetSearch({ chunkId: item.chunkId, chunkOrdinal: item.chunkOrdinal, anchor: item.anchor, quote: item.quote, startOffset: item.startOffset, endOffset: item.endOffset, pageRevision: item.pageRevision, indexVersion: item.indexVersion })}`);
  };
  const meta = nodeTypeMeta(node.type, ontology);
  return <aside className="kg-detail">
    <div className="kg-detail-head"><span className="badge" style={{ color: meta.color, borderColor: rgba(meta.color, 0.45) }}>{meta.label}</span><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭知识点详情">×</button></div>
    <h2>{node.name}</h2>
    {node.sense && <p className="kg-sense">{node.sense}</p>}
    <div className="kg-meta"><span>置信度 {Math.round(node.confidence * 100)}%</span><span>{node.pageCount} 份文档证据</span><span>{REVIEW_LABELS[node.reviewStatus]}</span></div>
    {node.definition && <blockquote>{node.definition}</blockquote>}
    {canEdit && <div className="kg-review"><span>审核</span>{(["confirmed", "pending", "rejected"] as const).map((value) => <button key={value} className={`btn btn-sm ${node.reviewStatus === value ? "active" : ""}`} onClick={() => void onReview(value)}>{REVIEW_LABELS[value]}</button>)}</div>}
    {error && <div className="kg-error">{error}</div>}
    <section><h3>原文证据</h3>{initialLoading ? <p className="hint">载入中…</p> : evidence.map((item) => <article className="kg-evidence" key={item.id}>
      <button onClick={() => openEvidence(item)}>{item.pageTitle}{item.chunkOrdinal != null ? ` · 片段 ${item.chunkOrdinal + 1}` : ""}</button>
      <p>{item.quote}</p><small>字符 {item.startOffset}–{item.endOffset} · 置信度 {Math.round(item.confidence * 100)}%</small>
    </article>)}{!initialLoading && !evidence.length && !error && <p className="hint">暂无证据</p>}
      {nextEvidenceCursor && <button className="btn btn-sm kg-detail-more" disabled={evidenceLoading || relationLoading} onClick={() => void loadMore("evidence", nextEvidenceCursor)}>{evidenceLoading ? "载入中…" : "加载更多证据"}</button>}
    </section>
    <section><h3>关联关系</h3>{initialLoading ? <p className="hint">载入中…</p> : relations.map((edge) => <article className="kg-relation" key={edge.key}>
      <button className="kg-relation-title" onClick={() => onSelectEdge(edge.key)}><strong>{edge.src.name}</strong><span style={{ color: relationTypeMeta(edge.type, ontology).color }}>{relationLabel(edge.type, ontology)}{edge.directed !== false ? " →" : " —"}</span><strong>{edge.dst.name}</strong></button>
      <p>{[edge.value, edge.unit, edge.condition].filter(Boolean).join(" · ") || edge.evidence.quote}</p>
      <button className="kg-evidence-link" onClick={() => openEvidence(edge.evidence)}>{edge.evidence.pageTitle} · 打开原文</button>
      <small>{Math.round(edge.confidence * 100)}% · {REVIEW_LABELS[edge.reviewStatus]}</small>
    </article>)}{!initialLoading && !relations.length && !error && <p className="hint">暂无关联关系</p>}
      {nextRelationCursor && <button className="btn btn-sm kg-detail-more" disabled={evidenceLoading || relationLoading} onClick={() => void loadMore("relations", nextRelationCursor)}>{relationLoading ? "载入中…" : "加载更多关系"}</button>}
    </section>
  </aside>;
}

function EdgeDetail({ edge, ontology, canEdit, onClose, onReview }: {
  edge: KnowledgeEdge;
  ontology: KnowledgeOntology | null;
  canEdit: boolean;
  onClose: () => void;
  onReview: (status: "pending" | "confirmed" | "rejected") => Promise<void>;
}) {
  const nav = useNavigate();
  const meta = relationTypeMeta(edge.type, ontology);
  const openEvidence = () => nav(`/pages/${edge.evidence.pageId}?${evidenceTargetSearch({ chunkId: edge.evidence.chunkId, chunkOrdinal: edge.evidence.chunkOrdinal, anchor: edge.evidence.anchor, quote: edge.evidence.quote, startOffset: edge.evidence.startOffset, endOffset: edge.evidence.endOffset, pageRevision: edge.evidence.pageRevision, indexVersion: edge.evidence.indexVersion })}`);
  return <aside className="kg-detail">
    <div className="kg-detail-head"><span className="badge" style={{ color: meta.color, borderColor: rgba(meta.color, 0.45) }}>{meta.label}</span><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭关系详情">×</button></div>
    <h2>{edge.src.name} {edge.directed !== false ? "→" : "—"} {edge.dst.name}</h2>
    <div className="kg-meta"><span>置信度 {Math.round(edge.confidence * 100)}%</span><span>{REVIEW_LABELS[edge.reviewStatus]}</span></div>
    {!![edge.value, edge.unit, edge.condition].filter(Boolean).length && <blockquote>{[edge.value, edge.unit, edge.condition].filter(Boolean).join(" · ")}</blockquote>}
    {canEdit && <div className="kg-review"><span>审核</span>{(["confirmed", "pending", "rejected"] as const).map((value) => <button key={value} className={`btn btn-sm ${edge.reviewStatus === value ? "active" : ""}`} onClick={() => void onReview(value)}>{REVIEW_LABELS[value]}</button>)}</div>}
    <section><h3>原文证据</h3><article className="kg-evidence"><button onClick={openEvidence}>{edge.evidence.pageTitle}{edge.evidence.chunkOrdinal != null ? ` · 片段 ${edge.evidence.chunkOrdinal + 1}` : ""}</button><p>{edge.evidence.quote}</p><small>字符 {edge.evidence.startOffset}–{edge.evidence.endOffset}</small></article></section>
  </aside>;
}

function KnowledgeWorkbench({ data, ontology, selectedId, selectedEdgeKey, onSelect, onSelectEdge }: {
  data: KnowledgeGraphPayload;
  ontology: KnowledgeOntology | null;
  selectedId: string | null;
  selectedEdgeKey: string | null;
  onSelect: (id: string | null) => void;
  onSelectEdge: (key: string | null) => void;
}) {
  return <div className="kg-workbench">
    <section className="kg-list"><h3>知识点 <span>{data.nodes.length}</span></h3><div>{data.nodes.map((node) => <button key={node.id} className={selectedId === node.id ? "active" : ""} onClick={() => onSelect(node.id)}><i style={{ background: nodeTypeMeta(node.type, ontology).color }} /><span>{node.name}<small>{nodeTypeMeta(node.type, ontology).label} · {node.pageCount} 份证据</small></span></button>)}</div></section>
    <section className="kg-list"><h3>关系 <span>{data.edges.length}</span></h3><div>{data.edges.map((edge) => <button key={edge.key} className={selectedEdgeKey === edge.key ? "active" : ""} onClick={() => onSelectEdge(edge.key)}><i style={{ background: relationTypeMeta(edge.type, ontology).color }} /><span>{edge.src.name} {edge.directed !== false ? "→" : "—"} {edge.dst.name}<small>{relationLabel(edge.type, ontology)} · {Math.round(edge.confidence * 100)}%</small></span></button>)}</div></section>
  </div>;
}

function OntologyEditor({ spaceId, ontology, onClose, onSaved }: {
  spaceId: string;
  ontology: KnowledgeOntology | null;
  onClose: () => void;
  onSaved: (close?: boolean) => Promise<void>;
}) {
  const [types, setTypes] = useState<KnowledgeOntologyType[]>(ontology?.types ?? []);
  const [relationTypes, setRelationTypes] = useState<KnowledgeOntologyRelationType[]>(ontology?.relationTypes ?? []);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [draftVersion, setDraftVersion] = useState<number | undefined>(ontology?.version);
  const [isDraft, setIsDraft] = useState(ontology?.status === "draft");
  const [dirty, setDirty] = useState(false);
  const patchType = (index: number, patch: Partial<KnowledgeOntologyType>) => { setDirty(true); setTypes((rows) => rows.map((row, i) => i === index ? { ...row, ...patch } : row)); };
  const patchRelation = (index: number, patch: Partial<KnowledgeOntologyRelationType>) => { setDirty(true); setRelationTypes((rows) => rows.map((row, i) => i === index ? { ...row, ...patch } : row)); };
  const save = async () => {
    setSaving(true); setError("");
    try {
      const saved = await api<KnowledgeOntology>(`/knowledge/spaces/${spaceId}/ontology`, { method: "PUT", body: { types, relationTypes, expectedVersion: isDraft ? draftVersion : 0 } });
      setDraftVersion(saved.version); setIsDraft(true); setDirty(false);
      await onSaved(false);
    } catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  };
  const generate = async () => {
    setSaving(true); setError("");
    try {
      const saved = await api<KnowledgeOntology>(`/knowledge/spaces/${spaceId}/ontology/generate`, { method: "POST", body: { expectedVersion: isDraft ? draftVersion : 0 } });
      setTypes(saved.types); setRelationTypes(saved.relationTypes); setDraftVersion(saved.version); setIsDraft(true); setDirty(false);
      await onSaved(false);
    } catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  };
  const publish = async () => {
    setSaving(true); setError("");
    try {
      await api(`/knowledge/spaces/${spaceId}/ontology/publish`, { method: "POST", body: { expectedVersion: draftVersion } });
      await onSaved();
    } catch (err) { setError(errorText(err)); } finally { setSaving(false); }
  };
  return <div className="kg-modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="kg-modal" role="dialog" aria-modal="true" aria-label="空间本体">
      <div className="kg-detail-head"><div><h2>Ontology</h2><p className="hint">空间级版本化本体。类型只决定标签与颜色，不限制知识抽取。</p></div><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭本体编辑器">×</button></div>
      <h3>知识点类型</h3>
      <div className="kg-ontology-grid">{types.map((row, index) => <div className="kg-ontology-row" key={`${row.key}-${index}`}>
        <input aria-label="类型标识" value={row.key} onChange={(e) => patchType(index, { key: e.target.value })} />
        <input aria-label="类型名称" value={row.label} onChange={(e) => patchType(index, { label: e.target.value })} />
        <input aria-label="类型说明" value={row.description} onChange={(e) => patchType(index, { description: e.target.value })} />
        <input aria-label="类型颜色" type="color" value={row.color} onChange={(e) => patchType(index, { color: e.target.value })} />
        <button className="btn btn-sm" onClick={() => { setDirty(true); setTypes((rows) => rows.filter((_, i) => i !== index)); }}>删除</button>
      </div>)}</div>
      <button className="btn btn-sm" onClick={() => { setDirty(true); setTypes((rows) => [...rows, { key: `type_${rows.length + 1}`, label: "新类型", description: "", color: FALLBACK_COLORS[rows.length % FALLBACK_COLORS.length]! }]); }}>添加类型</button>
      <h3>关系类型</h3>
      <div className="kg-ontology-grid">{relationTypes.map((row, index) => <div className="kg-ontology-row" key={`${row.key}-${index}`}>
        <input aria-label="关系标识" value={row.key} onChange={(e) => patchRelation(index, { key: e.target.value })} />
        <input aria-label="关系名称" value={row.label} onChange={(e) => patchRelation(index, { label: e.target.value })} />
        <input aria-label="关系说明" value={row.description} onChange={(e) => patchRelation(index, { description: e.target.value })} />
        <input aria-label="关系颜色" type="color" value={row.color} onChange={(e) => patchRelation(index, { color: e.target.value })} />
        <label className="kg-check"><input type="checkbox" checked={row.directed} onChange={(e) => patchRelation(index, { directed: e.target.checked })} />有向</label>
        <button className="btn btn-sm" onClick={() => { setDirty(true); setRelationTypes((rows) => rows.filter((_, i) => i !== index)); }}>删除</button>
      </div>)}</div>
      <button className="btn btn-sm" onClick={() => { setDirty(true); setRelationTypes((rows) => [...rows, { key: `relation_${rows.length + 1}`, label: "新关系", description: "", color: FALLBACK_COLORS[rows.length % FALLBACK_COLORS.length]!, directed: true }]); }}>添加关系</button>
      {error && <div className="kg-error">{error}</div>}
      <footer><button className="btn" onClick={onClose}>取消</button><button className="btn" disabled={saving} onClick={() => void generate()}>AI 生成</button><button className="btn" disabled={saving} onClick={() => void save()}>{saving ? "处理中…" : "保存草稿"}</button><button className="btn btn-primary" disabled={saving || !isDraft || dirty} onClick={() => void publish()}>发布本体</button></footer>
    </section>
  </div>;
}
