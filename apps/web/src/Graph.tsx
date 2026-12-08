import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError, type GraphNode, type GraphPayload, type PageEdgeKind } from "./api";
import { useAuth } from "./auth";
import { TopBar } from "./components/TopBar";

const KIND_LABELS: Record<PageEdgeKind, string> = { link: "引用", semantic: "相似", topic: "主题" };
const KIND_COLORS: Record<PageEdgeKind, string> = { link: "#e07a3a", semantic: "#4a7dd6", topic: "#2f9e6b" };
const TYPE_LABELS: Record<string, string> = { note: "笔记", file: "文件", webclip: "网页剪藏" };
const PALETTE = [
  "#38bdf8", "#6366f1", "#a78bfa", "#f472b6", "#fb7185", "#f59e0b",
  "#84cc16", "#2dd4bf", "#22d3ee", "#60a5fa", "#c084fc", "#f87171",
];
const clamp01 = (n: number) => Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
const alphaColor = (hex: string, alpha: number) => {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255},${alpha})`;
};
const mixColor = (hex: string, target: string, amount: number) => {
  const a = Number.parseInt(hex.slice(1), 16);
  const b = Number.parseInt(target.slice(1), 16);
  const t = clamp01(amount);
  const channel = (shift: number) => Math.round(((a >> shift) & 255) * (1 - t) + ((b >> shift) & 255) * t);
  return `#${[channel(16), channel(8), channel(0)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
};
const strengthColor = (hex: string, strength: number, dark: boolean) => {
  const value = clamp01(strength);
  return dark ? mixColor(hex, "#ffffff", (value - 0.5) * 0.24) : mixColor(hex, "#172033", (value - 0.5) * 0.2);
};
const edgeStrength = (kind: PageEdgeKind, weight: number) => {
  if (kind === "link" || !Number.isFinite(weight)) return kind === "link" ? 0.5 : 0;
  return clamp01((weight - (kind === "semantic" ? 0.8 : 0.35)) / (kind === "semantic" ? 0.2 : 0.65));
};
const hashOf = (id: string) => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
};

type Point = { id: string; x: number; y: number; vx: number; vy: number };

function nodeStrengths(data: GraphPayload): Map<string, number> {
  const sums = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const edge of data.edges) {
    if (edge.kind === "link") continue;
    const value = edgeStrength(edge.kind, edge.weight);
    sums.set(edge.from, (sums.get(edge.from) ?? 0) + value);
    sums.set(edge.to, (sums.get(edge.to) ?? 0) + value);
    counts.set(edge.from, (counts.get(edge.from) ?? 0) + 1);
    counts.set(edge.to, (counts.get(edge.to) ?? 0) + 1);
  }
  const maxDegree = Math.max(0, ...data.nodes.map((n) => n.degree));
  const degreeScale = Math.log1p(maxDegree);
  return new Map(data.nodes.map((node) => {
    const relation = degreeScale > 0 ? clamp01(Math.log1p(node.degree) / degreeScale) : 0;
    const count = counts.get(node.id) ?? 0;
    const content = count > 0 ? clamp01((sums.get(node.id) ?? 0) / count) : relation;
    return [node.id, clamp01(content * 0.65 + relation * 0.35)];
  }));
}

const NODE_LIMIT = 300;

export function Graph() {
  const { me } = useAuth();
  const nav = useNavigate();
  const [spaceId, setSpaceId] = useState("");
  const [kinds, setKinds] = useState<Record<PageEdgeKind, boolean>>({ link: true, semantic: true, topic: true });
  const [data, setData] = useState<GraphPayload | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [hover, setHover] = useState<{ node: GraphNode; x: number; y: number } | null>(null);
  const [focusCluster, setFocusCluster] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const loadSequence = useRef(0);
  const selectedNode = selectedId && data ? (data.nodes.find((n) => n.id === selectedId) ?? null) : null;
  const clusterColors = useMemo(() => new Map(
    [...(data?.clusters ?? [])]
      .sort((a, b) => b.size - a.size || a.id.localeCompare(b.id))
      .map((cluster, i) => [cluster.id, PALETTE[i % PALETTE.length]!]),
  ), [data?.clusters]);
  const strengths = useMemo(() => data ? nodeStrengths(data) : new Map<string, number>(), [data]);

  const activeKinds = useMemo(
    () => (Object.keys(kinds) as PageEdgeKind[]).filter((k) => kinds[k]),
    [kinds],
  );
  const kindsKey = activeKinds.join(",");

  const load = () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    const q = new URLSearchParams({ limit: String(NODE_LIMIT) });
    if (spaceId) q.set("spaceIds", spaceId);
    if (activeKinds.length < 3) q.set("kinds", activeKinds.join(","));
    api<GraphPayload>(`/graph?${q.toString()}`)
      .then((payload) => {
        if (sequence !== loadSequence.current) return;
        setData(payload);
        setError("");
      })
      .catch((err) => {
        if (sequence === loadSequence.current) setError(err instanceof ApiError ? err.message : String(err));
      })
      .finally(() => {
        if (sequence === loadSequence.current) setLoading(false);
      });
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId, kindsKey]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    setHover(null);
    setSelectedId((id) => id && data?.nodes.some((node) => node.id === id) ? id : null);
    setFocusCluster((id) => id && data?.clusters.some((cluster) => cluster.id === id) ? id : null);
  }, [data]);

  const rebuild = async () => {
    setNotice("正在重建…");
    try {
      const r = await api<{ pages: number; failed: number; edges: number; ms: number }>("/admin/graph/rebuild", {
        method: "POST",
        body: {},
      });
      setNotice(`重建完成：${r.pages} 页 / ${r.edges} 条边${r.failed ? `，失败 ${r.failed}` : ""}（${r.ms} ms）`);
      await load();
    } catch (err) {
      setNotice(err instanceof ApiError ? `${err.code}：${err.message}` : String(err));
    }
  };

  return (
    <div className="graph-root">
      <TopBar mode="workbench" />
      <div className="graph-toolbar">
        <label className="field-inline">
          <span>空间</span>
          <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
            <option value="">全部可见</option>
            {(me?.spaces ?? []).map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </label>
        {(Object.keys(KIND_LABELS) as PageEdgeKind[]).map((k) => (
          <label key={k} className="graph-kind">
            <input
              type="checkbox"
              checked={kinds[k]}
              disabled={kinds[k] && activeKinds.length === 1}
              onChange={(e) => setKinds((prev) => ({ ...prev, [k]: e.target.checked }))}
            />
            <span className="dot" style={{ background: KIND_COLORS[k] }} />
            {KIND_LABELS[k]}
          </label>
        ))}
        <button className="btn btn-sm" onClick={() => void load()} disabled={loading}>
          {loading ? "载入中…" : "刷新"}
        </button>
        {(me?.user.isSystemAdmin || me?.canMaintain) && (
          <button className="btn btn-sm" onClick={() => void rebuild()} disabled={loading}>
            重建图谱
          </button>
        )}
        <span className="spacer" />
        {data && (
          <span className="hint">
            {data.nodes.length} 页 · {data.edges.length} 条边 · {data.clusters.length} 个主题簇
            {data.truncated ? `（仅显示最近 ${NODE_LIMIT} 页）` : ""}
          </span>
        )}
      </div>
      {notice && <div className="graph-notice">{notice}</div>}
      {error ? (
        <div className="empty">{error}</div>
      ) : !data ? (
        <div className="empty">正在载入图谱…</div>
      ) : data.nodes.length === 0 ? (
        <div className="empty">当前筛选下没有可显示的页面。</div>
      ) : (
        <>
          <div className="graph-stage">
            <GraphCanvas
              data={data}
              focusCluster={focusCluster}
              selectedId={selectedId}
              clusterColors={clusterColors}
              strengths={strengths}
              onHover={setHover}
              onSelect={setSelectedId}
              onOpen={(id) => nav(`/pages/${id}`)}
            />
            {hover && (
              <div className="graph-tip" style={{ left: hover.x + 14, top: hover.y + 12 }}>
                <strong>{hover.node.title}</strong>
                <span>{data.clusters.find((cluster) => cluster.id === hover.node.clusterId)?.label ?? "未分类"} · {hover.node.spaceName} · 连接 {hover.node.degree}</span>
              </div>
            )}
            <GraphLegend
              data={data}
              colors={clusterColors}
              focus={focusCluster}
              open={legendOpen}
              onToggle={() => setLegendOpen((open) => !open)}
              onFocus={setFocusCluster}
            />
            {selectedNode && (
              <GraphDetail
                node={selectedNode}
                cluster={data.clusters.find((c) => c.id === selectedNode.clusterId)?.label ?? ""}
                onClose={() => setSelectedId(null)}
                onOpen={() => nav(`/pages/${selectedNode.id}`)}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function GraphCanvas({
  data,
  focusCluster,
  selectedId,
  clusterColors,
  strengths,
  onHover,
  onSelect,
  onOpen,
}: {
  data: GraphPayload;
  focusCluster: string | null;
  selectedId: string | null;
  clusterColors: Map<string, string>;
  strengths: Map<string, number>;
  onHover: (h: { node: GraphNode; x: number; y: number } | null) => void;
  onSelect: (id: string | null) => void;
  onOpen: (id: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const points = useRef(new Map<string, Point>());
  const view = useRef({ scale: 1, x: 0, y: 0 });
  const hoverId = useRef<string | null>(null);
  const keyboardId = useRef<string | null>(null);
  const focusFromPointer = useRef(false);
  const scales = useRef(new Map<string, number>());
  const focusRef = useRef<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  const hoverCb = useRef(onHover);
  const selectCb = useRef(onSelect);
  const openCb = useRef(onOpen);
  const redrawRef = useRef<(() => void) | null>(null);
  const motionRef = useRef<(() => void) | null>(null);
  const drag = useRef<{
    mode: "pan" | "node";
    id?: string;
    sx: number;
    sy: number;
    vx: number;
    vy: number;
    moved: boolean;
  } | null>(null);

  focusRef.current = focusCluster;
  selectedRef.current = selectedId;
  hoverCb.current = onHover;
  selectCb.current = onSelect;
  openCb.current = onOpen;

  const nodeById = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data.nodes]);
  const radius = (n: GraphNode) => Math.min(14, 4 + Math.sqrt(n.degree) * 1.6);

  // 初始化坐标：按主题簇摆在圆周上，再由力导向收敛。
  useEffect(() => {
    const map = new Map<string, Point>();
    const clusterIds = [...new Set(data.nodes.map((n) => n.clusterId))];
    const slots = new Map(clusterIds.map((c, i) => [c, i]));
    data.nodes.forEach((n, i) => {
      const ci = slots.get(n.clusterId) ?? 0;
      const baseA = (ci / Math.max(1, clusterIds.length)) * Math.PI * 2;
      const seed = hashOf(n.id);
      const jitter = (seed % 1000) / 1000 * 0.63;
      map.set(n.id, {
        id: n.id,
        x: Math.cos(baseA + jitter) * 300 + (((seed >>> 8) % 5) - 2) * 26,
        y: Math.sin(baseA + jitter) * 300 + (((seed >>> 16) % 3) - 1) * 26 + i * 0.001,
        vx: 0,
        vy: 0,
      });
    });
    points.current = map;
    scales.current.clear();
    view.current = { scale: 1, x: 0, y: 0 };
    hoverId.current = null;
    keyboardId.current = null;
  }, [data]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let width = 0;
    let height = 0;
    let userMoved = false;

    const edges = data.edges.filter((e) => points.current.has(e.from) && points.current.has(e.to));
    const adj = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adj.has(e.from)) adj.set(e.from, new Set());
      if (!adj.has(e.to)) adj.set(e.to, new Set());
      adj.get(e.from)!.add(e.to);
      adj.get(e.to)!.add(e.from);
    }

    // 一次性收敛力导向：常驻 rAF 会让节点停在能量地板上永久微动（观感抖动），
    // 改为挂载时算完、之后只在交互/尺寸/主题变化时重绘。
    const layout = () => {
      const pts = [...points.current.values()];
      const n = pts.length;
      const iters = n > 160 ? 200 : 320;
      for (let k = 0; k < iters; k++) {
        const cool = 0.9 - (0.75 * k) / iters;
        for (let i = 0; i < n; i++) {
          const a = pts[i]!;
          for (let j = i + 1; j < n; j++) {
            const b = pts[j]!;
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) {
              const seed = hashOf(`${a.id}:${b.id}`);
              dx = ((seed % 1000) / 1000) - 0.5;
              dy = (((seed >>> 10) % 1000) / 1000) - 0.5;
              d2 = 1;
            }
            const f = 6200 / d2;
            const d = Math.sqrt(d2);
            const fx = (dx / d) * f;
            const fy = (dy / d) * f;
            a.vx -= fx;
            a.vy -= fy;
            b.vx += fx;
            b.vy += fy;
          }
        }
        for (const e of edges) {
          const a = points.current.get(e.from);
          const b = points.current.get(e.to);
          if (!a || !b) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const f = (d - 124) * 0.012 * (e.kind === "link" ? 1.6 : 1);
          const fx = (dx / d) * f;
          const fy = (dy / d) * f;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
        for (const p of pts) {
          p.vx -= p.x * 0.0022;
          p.vy -= p.y * 0.0022;
          p.vx *= 0.86;
          p.vy *= 0.86;
          p.x += p.vx * cool;
          p.y += p.vy * cool;
        }
      }
    };

    const worldToScreen = (x: number, y: number) => ({
      x: x * view.current.scale + view.current.x + width / 2,
      y: y * view.current.scale + view.current.y + height / 2,
    });
    const screenToWorld = (x: number, y: number) => ({
      x: (x - width / 2 - view.current.x) / view.current.scale,
      y: (y - height / 2 - view.current.y) / view.current.scale,
    });

    const isDark = () =>
      document.documentElement.dataset.theme === "dark" ||
      (document.documentElement.dataset.theme === undefined &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    const targetScaleOf = (id: string | null) => {
      if (id && id === selectedRef.current) return 1.4;
      if (id && id === hoverId.current) return 1.3;
      if (id && id === keyboardId.current) return 1.15;
      return 1;
    };
    const visualRadius = (node: GraphNode) =>
      radius(node) * Math.min(1.6, Math.max(0.7, view.current.scale)) * (scales.current.get(node.id) ?? 1);
    let background: HTMLCanvasElement | null = null;
    let backgroundKey = "";
    const glowSprites = new Map<string, HTMLCanvasElement>();
    const sphereSprites = new Map<string, HTMLCanvasElement>();
    const glowSprite = (hex: string) => {
      const cached = glowSprites.get(hex);
      if (cached) return cached;
      const sprite = document.createElement("canvas");
      sprite.width = 128;
      sprite.height = 128;
      const sctx = sprite.getContext("2d")!;
      const gradient = sctx.createRadialGradient(64, 64, 4, 64, 64, 64);
      gradient.addColorStop(0, alphaColor(hex, 0.5));
      gradient.addColorStop(0.28, alphaColor(hex, 0.22));
      gradient.addColorStop(1, alphaColor(hex, 0));
      sctx.fillStyle = gradient;
      sctx.fillRect(0, 0, 128, 128);
      glowSprites.set(hex, sprite);
      return sprite;
    };
    const sphereSprite = (hex: string) => {
      const cached = sphereSprites.get(hex);
      if (cached) return cached;
      const sprite = document.createElement("canvas");
      sprite.width = 96;
      sprite.height = 96;
      const sctx = sprite.getContext("2d")!;
      const gradient = sctx.createRadialGradient(34, 29, 2, 48, 48, 47);
      gradient.addColorStop(0, mixColor(hex, "#ffffff", 0.62));
      gradient.addColorStop(0.34, hex);
      gradient.addColorStop(1, mixColor(hex, "#172033", 0.34));
      sctx.fillStyle = gradient;
      sctx.beginPath();
      sctx.arc(48, 48, 47, 0, Math.PI * 2);
      sctx.fill();
      sphereSprites.set(hex, sprite);
      return sprite;
    };
    const paintBackground = (dark: boolean) => {
      const dpr = window.devicePixelRatio || 1;
      const key = `${width}:${height}:${dpr}:${dark}`;
      if (background && backgroundKey === key) return;
      background = document.createElement("canvas");
      background.width = Math.max(1, Math.round(width * dpr));
      background.height = Math.max(1, Math.round(height * dpr));
      const bctx = background.getContext("2d")!;
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const gradient = bctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, dark ? "#071426" : "#f4f8ff");
      gradient.addColorStop(1, dark ? "#0d1b2e" : "#eaf1fb");
      bctx.fillStyle = gradient;
      bctx.fillRect(0, 0, width, height);
      const aura = bctx.createRadialGradient(width * 0.48, height * 0.44, 0, width * 0.48, height * 0.44, Math.max(width, height) * 0.62);
      aura.addColorStop(0, dark ? "rgba(37,99,235,0.10)" : "rgba(59,130,246,0.07)");
      aura.addColorStop(1, "rgba(37,99,235,0)");
      bctx.fillStyle = aura;
      bctx.fillRect(0, 0, width, height);
      bctx.fillStyle = dark ? "rgba(125,211,252,0.10)" : "rgba(41,56,76,0.12)";
      for (let gx = 14; gx < width; gx += 26) {
        for (let gy = 14; gy < height; gy += 26) bctx.fillRect(gx, gy, 1.1, 1.1);
      }
      backgroundKey = key;
    };

    const draw = () => {
      if (width <= 0 || height <= 0) return;
      const now = performance.now();
      const { scale } = view.current;
      const dark = isDark();
      (canvas as HTMLCanvasElement & { __scale?: number }).__scale = scale;
      ctx.clearRect(0, 0, width, height);
      paintBackground(dark);
      ctx.drawImage(background!, 0, 0, width, height);

      const hovered = hoverId.current;
      const hoverNb = hovered ? adj.get(hovered) : null;
      const selected = selectedRef.current && nodeById.has(selectedRef.current) ? selectedRef.current : null;
      const selNb = selected ? adj.get(selected) : null;
      const keyboard = keyboardId.current && nodeById.has(keyboardId.current) ? keyboardId.current : null;
      const cluster = focusRef.current;
      const dim = (id: string) => {
        const n = nodeById.get(id);
        if (cluster && n && n.clusterId !== cluster) return 0.12;
        if (selected) return id === selected || selNb?.has(id) ? 1 : 0.38;
        if (hovered && id !== hovered && !hoverNb?.has(id)) return 0.35;
        return 1;
      };
      for (const node of data.nodes) {
        const target = targetScaleOf(node.id);
        const current = scales.current.get(node.id) ?? 1;
        const next = reducedMotion || Math.abs(target - current) < 0.002 ? target : current + (target - current) * 0.18;
        if (next === 1) scales.current.delete(node.id);
        else scales.current.set(node.id, next);
      }

      // 边：默认灰色细弧线；选中或悬停时只提亮相关边，避免满屏彩色噪声。
      edges.forEach((e, idx) => {
        const a = points.current.get(e.from)!;
        const b = points.current.get(e.to)!;
        const pa = worldToScreen(a.x, a.y);
        const pb = worldToScreen(b.x, b.y);
        const touchesSel = selected && (e.from === selected || e.to === selected);
        const touchesHover = hovered && (e.from === hovered || e.to === hovered);
        const strength = edgeStrength(e.kind, e.weight);
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const len = Math.hypot(dx, dy) || 1;
        const bend = (e.kind === "link" ? 0.16 : 0.1) + (idx % 4) * 0.012;
        const mx = (pa.x + pb.x) / 2 - (dy / len) * len * bend;
        const my = (pa.y + pb.y) / 2 + (dx / len) * len * bend;
        const clusterColor = clusterColors.get(nodeById.get(e.from)?.clusterId ?? "") ?? "#38bdf8";
        ctx.strokeStyle = touchesSel ? "#67e8f9" : touchesHover ? clusterColor : dark ? "#29435d" : "#b7c8dc";
        ctx.globalAlpha = touchesSel ? 0.95 : touchesHover ? 0.72 : (0.24 + strength * 0.34) * Math.min(dim(e.from), dim(e.to));
        ctx.lineWidth = touchesSel ? 1.8 + strength * 0.8 : 0.65 + strength * 0.85;
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.quadraticCurveTo(mx, my, pb.x, pb.y);
        ctx.stroke();
      });
      ctx.globalAlpha = 1;

      // 中小规模图全量标注；大图只标高连接度节点，选中时只标选中与邻居，交给避让排布。
      const labelIds = new Set<string>();
      if (data.nodes.length <= 140) data.nodes.forEach((n) => labelIds.add(n.id));
      else [...data.nodes].sort((a, b) => b.degree - a.degree).slice(0, 40).forEach((n) => labelIds.add(n.id));
      if (selected) {
        labelIds.add(selected);
        selNb?.forEach((id) => labelIds.add(id));
      }
      if (hovered) labelIds.add(hovered);
      if (keyboard) labelIds.add(keyboard);

      const labelCand: Array<{ n: GraphNode; x: number; y: number; r: number }> = [];
      const diagnostics: Array<Record<string, unknown>> = [];
      for (const n of data.nodes) {
        const p = points.current.get(n.id);
        if (!p) continue;
        const s = worldToScreen(p.x, p.y);
        const active = n.id === selected || n.id === hovered || n.id === keyboard;
        const phase = (hashOf(n.id) / 2 ** 32) * Math.PI * 2;
        const pulse = active && !reducedMotion ? 0.5 + 0.5 * Math.sin(now * (Math.PI * 2 / 2600) + phase) : 0;
        const baseRadius = radius(n) * Math.min(1.6, Math.max(0.7, scale));
        const r = baseRadius * (scales.current.get(n.id) ?? 1) * (1 + pulse * 0.018);
        const haloRadius = r + (active ? 8 + pulse * 8 : 5);
        const fill = strengthColor(clusterColors.get(n.clusterId) ?? PALETTE[0]!, strengths.get(n.id) ?? 0, dark);
        const dimmed = dim(n.id);
        const visible = s.x >= -40 && s.y >= -40 && s.x <= width + 40 && s.y <= height + 40;
        ctx.globalAlpha = dimmed * (active ? 0.9 : 0.62);
        ctx.drawImage(glowSprite(fill), s.x - haloRadius, s.y - haloRadius, haloRadius * 2, haloRadius * 2);
        if (active) {
          const feedbackRadius = haloRadius + 7;
          ctx.globalAlpha = 0.8;
          ctx.drawImage(glowSprite("#67e8f9"), s.x - feedbackRadius, s.y - feedbackRadius, feedbackRadius * 2, feedbackRadius * 2);
        }
        ctx.globalAlpha = dimmed;
        ctx.drawImage(sphereSprite(fill), s.x - r, s.y - r, r * 2, r * 2);
        if (n.id === keyboard) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = dark ? "#e0f2fe" : "#172554";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(s.x, s.y, r + 5, 0, Math.PI * 2);
          ctx.stroke();
        }
        diagnostics.push({
          id: n.id, clusterId: n.clusterId, color: fill, x: s.x, y: s.y,
          baseRadius, radius: r, scale: scales.current.get(n.id) ?? 1,
          pulse, haloRadius, dim: dimmed, visible,
        });
        if (visible && labelIds.has(n.id)) labelCand.push({ n, x: s.x, y: s.y, r });
      }
      ctx.globalAlpha = 1;

      // 标签避让：按 选中 > 悬停 > 连接度 排序，压到已有标签矩形就跳过；描边保证压在边线上也清晰。
      labelCand.sort((a, b) => {
        const rank = (n: GraphNode) =>
          n.id === selected ? 0 : n.id === hovered ? 1 : n.id === keyboard ? 2 : selected && selNb?.has(n.id) ? 3 : 4;
        return rank(a.n) - rank(b.n) || b.n.degree - a.n.degree;
      });
      const placed: Array<[number, number, number, number]> = [];
      ctx.textAlign = "center";
      for (const c of labelCand) {
        const picked = c.n.id === selected;
        ctx.font = picked ? "600 12.5px system-ui, sans-serif" : "12px system-ui, sans-serif";
        const label = c.n.title.length > 16 ? `${c.n.title.slice(0, 15)}…` : c.n.title;
        const w = ctx.measureText(label).width;
        const box: [number, number, number, number] = [c.x - w / 2 - 4, c.y + c.r + 2, w + 8, 18];
        const clash = placed.some(
          (b) => box[0] < b[0] + b[2] && b[0] < box[0] + box[2] && box[1] < b[1] + b[3] && b[1] < box[1] + box[3],
        );
        if (clash) continue;
        placed.push(box);
        ctx.globalAlpha = picked ? 1 : Math.max(0.42, dim(c.n.id));
        ctx.lineWidth = 2.6;
        ctx.strokeStyle = dark ? "#071426" : "#f4f8ff";
        ctx.strokeText(label, c.x, c.y + c.r + 13);
        ctx.fillStyle = picked ? (dark ? "#ffffff" : "#121a26") : dark ? "#c9d2dd" : "#435061";
        ctx.fillText(label, c.x, c.y + c.r + 13);
      }
      ctx.globalAlpha = 1;
      (canvas as HTMLCanvasElement & { __graph?: unknown }).__graph = {
        nodes: diagnostics,
        selectedId: selected,
        hoverId: hovered,
        keyboardId: keyboard,
        animating: !reducedMotion && (!!selected || !!hovered || !!keyboard || scales.current.size > 0),
        reducedMotion,
        dark,
        dpr: window.devicePixelRatio || 1,
        rect: (() => { const r = canvas.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })(),
      };
    };

    const requestDraw = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
      });
    };
    redrawRef.current = requestDraw;

    const fit = () => {
      if (userMoved || width <= 0 || height <= 0) return;
      const pts = [...points.current.values()];
      if (!pts.length) return;
      const minX = Math.min(...pts.map((p) => p.x));
      const maxX = Math.max(...pts.map((p) => p.x));
      const minY = Math.min(...pts.map((p) => p.y));
      const maxY = Math.max(...pts.map((p) => p.y));
      const w = Math.max(1, maxX - minX);
      const h = Math.max(1, maxY - minY);
      const pad = 48;
      const scale = Math.min(2, Math.max(0.2, Math.min((width - pad * 2) / w, (height - pad * 2) / h)));
      view.current = { scale, x: -((minX + maxX) / 2) * scale, y: -((minY + maxY) / 2) * scale };
    };

    // 画布尺寸交给 CSS（absolute + 100%），这里只同步位图尺寸并立即重绘，
    // 避免把 style 写回布局造成 ResizeObserver 回环。
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      width = wrap.clientWidth;
      height = wrap.clientHeight;
      const pw = Math.max(1, Math.round(width * dpr));
      const ph = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      background = null;
      backgroundKey = "";
      fit();
      draw();
    };

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = motionQuery.matches;
    let motionRaf = 0;
    let lastMotionFrame = 0;
    const motionStep = (now: number) => {
      motionRaf = 0;
      if (document.hidden || reducedMotion) return;
      if (now - lastMotionFrame >= 33) {
        lastMotionFrame = now;
        draw();
      }
      const active = !!selectedRef.current || !!hoverId.current || !!keyboardId.current;
      if (active || scales.current.size > 0) motionRaf = requestAnimationFrame(motionStep);
    };
    const ensureMotion = () => {
      if (reducedMotion || document.hidden) {
        requestDraw();
        return;
      }
      if (!motionRaf) {
        lastMotionFrame = 0;
        motionRaf = requestAnimationFrame(motionStep);
      }
    };
    const stopMotion = () => {
      if (motionRaf) cancelAnimationFrame(motionRaf);
      motionRaf = 0;
    };
    motionRef.current = ensureMotion;
    const onMotionPrefChange = () => {
      reducedMotion = motionQuery.matches;
      stopMotion();
      requestDraw();
      if (!reducedMotion) ensureMotion();
    };
    const onVisibility = () => {
      if (document.hidden) stopMotion();
      else {
        requestDraw();
        ensureMotion();
      }
    };
    motionQuery.addEventListener("change", onMotionPrefChange);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("resize", resize);

    layout();
    (canvas as HTMLCanvasElement & { __layout?: unknown }).__layout = [...points.current.values()].map((p) => [p.id, Math.round(p.x * 1000) / 1000, Math.round(p.y * 1000) / 1000]);
    resize();
    // 挂载瞬间容器可能还未布局（宽高 0），下一帧补测一次。
    const kick = requestAnimationFrame(resize);
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    const themeObs = new MutationObserver(() => requestDraw());
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    const hit = (cx: number, cy: number): GraphNode | null => {
      let best: { node: GraphNode; d: number } | null = null;
      for (const n of data.nodes) {
        const p = points.current.get(n.id);
        if (!p) continue;
        const s = worldToScreen(p.x, p.y);
        const d = Math.hypot(s.x - cx, s.y - cy);
        const r = visualRadius(n) + 5;
        if (d <= r && (!best || d < best.d)) best = { node: n, d };
      }
      return best?.node ?? null;
    };

    const local = (e: { clientX: number; clientY: number }) => {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const onDown = (e: PointerEvent) => {
      userMoved = true;
      focusFromPointer.current = true;
      keyboardId.current = null;
      const { x, y } = local(e);
      const n = hit(x, y);
      canvas.setPointerCapture(e.pointerId);
      drag.current = n
        ? { mode: "node", id: n.id, sx: x, sy: y, vx: 0, vy: 0, moved: false }
        : { mode: "pan", sx: x, sy: y, vx: view.current.x, vy: view.current.y, moved: false };
    };
    const onMove = (e: PointerEvent) => {
      const { x, y } = local(e);
      const d = drag.current;
      if (d) {
        if (Math.hypot(x - d.sx, y - d.sy) > 3) d.moved = true;
        if (d.mode === "pan") {
          view.current.x = d.vx + (x - d.sx);
          view.current.y = d.vy + (y - d.sy);
        } else if (d.id) {
          const p = points.current.get(d.id);
          if (p) {
            const w = screenToWorld(x, y);
            p.x = w.x;
            p.y = w.y;
          }
        }
        requestDraw();
        hoverCb.current(null);
        return;
      }
      const n = hit(x, y);
      const id = n?.id ?? null;
      if (hoverId.current !== id) {
        hoverId.current = id;
        requestDraw();
        ensureMotion();
      }
      canvas.style.cursor = n ? "pointer" : "grab";
      // 提示框按视口坐标定位（position: fixed），避免随画布滚动/缩放漂移。
      hoverCb.current(n ? { node: n, x: e.clientX, y: e.clientY } : null);
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (d && !d.moved) {
        if (d.mode === "node" && d.id) selectCb.current(d.id);
        else if (d.mode === "pan") selectCb.current(null);
      }
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {
        /* pointer may already be released */
      }
      ensureMotion();
    };
    const onCancel = () => {
      drag.current = null;
      hoverId.current = null;
      hoverCb.current(null);
      requestDraw();
      ensureMotion();
    };
    const onDbl = (e: MouseEvent) => {
      const { x, y } = local(e);
      const n = hit(x, y);
      if (n) openCb.current(n.id);
    };
    const onLeave = () => {
      if (hoverId.current) {
        hoverId.current = null;
        requestDraw();
        ensureMotion();
      }
      hoverCb.current(null);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      userMoved = true;
      const { x, y } = local(e);
      const before = screenToWorld(x, y);
      const factor = Math.exp(-e.deltaY * 0.0012);
      view.current.scale = Math.min(4, Math.max(0.25, view.current.scale * factor));
      const after = screenToWorld(x, y);
      // 保持光标下的世界坐标不动
      view.current.x += (after.x - before.x) * view.current.scale;
      view.current.y += (after.y - before.y) * view.current.scale;
      requestDraw();
    };

    const keyboardNodes = [...data.nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
    const describeKeyboard = () => {
      const node = keyboardId.current ? nodeById.get(keyboardId.current) : null;
      canvas.setAttribute("aria-label", node
        ? `知识图谱，当前节点：${node.title}。方向键切换，回车查看详情，O 打开页面，Esc 关闭。`
        : "知识图谱。方向键浏览节点，回车查看详情，O 打开页面，Esc 关闭。滚轮缩放，拖拽平移。");
    };
    const onFocus = () => {
      if (focusFromPointer.current) {
        focusFromPointer.current = false;
        keyboardId.current = null;
        describeKeyboard();
        requestDraw();
        return;
      }
      if (!keyboardId.current) keyboardId.current = selectedRef.current ?? keyboardNodes[0]?.id ?? null;
      describeKeyboard();
      requestDraw();
      ensureMotion();
    };
    const onBlur = () => {
      focusFromPointer.current = false;
      keyboardId.current = null;
      describeKeyboard();
      requestDraw();
      ensureMotion();
    };
    const onKey = (event: KeyboardEvent) => {
      focusFromPointer.current = false;
      if (event.key === "Escape") {
        keyboardId.current = null;
        selectCb.current(null);
      } else if (event.key === "Enter" && keyboardId.current) {
        selectCb.current(keyboardId.current);
      } else if (event.key.toLowerCase() === "o" && keyboardId.current) {
        openCb.current(keyboardId.current);
      } else if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) {
        const current = Math.max(0, keyboardNodes.findIndex((node) => node.id === (keyboardId.current ?? selectedRef.current)));
        const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
        const index = event.key === "Home" ? 0 : event.key === "End" ? keyboardNodes.length - 1
          : (current + (forward ? 1 : -1) + keyboardNodes.length) % keyboardNodes.length;
        keyboardId.current = keyboardNodes[index]?.id ?? null;
      } else {
        return;
      }
      event.preventDefault();
      describeKeyboard();
      hoverCb.current(null);
      requestDraw();
      ensureMotion();
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onCancel);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("dblclick", onDbl);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("focus", onFocus);
    canvas.addEventListener("blur", onBlur);
    canvas.addEventListener("keydown", onKey);
    describeKeyboard();
    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(kick);
      ro.disconnect();
      themeObs.disconnect();
      redrawRef.current = null;
      motionRef.current = null;
      motionQuery.removeEventListener("change", onMotionPrefChange);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", resize);
      stopMotion();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("dblclick", onDbl);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("focus", onFocus);
      canvas.removeEventListener("blur", onBlur);
      canvas.removeEventListener("keydown", onKey);
    };
  }, [data, nodeById, clusterColors, strengths]);

  // 主题簇聚焦/选中节点只改高亮，不重排布局。
  useEffect(() => {
    redrawRef.current?.();
    motionRef.current?.();
  }, [focusCluster, selectedId]);

  return (
    <div className="graph-canvas-wrap" ref={wrapRef}>
      <canvas ref={canvasRef} tabIndex={0} role="application" aria-label="知识图谱。方向键浏览节点，回车查看详情，O 打开页面，Esc 关闭。滚轮缩放，拖拽平移。" />
      <div className="graph-help">滚轮缩放 · 拖拽平移 · 点击查看关联 · 双击打开页面 · 方向键浏览</div>
    </div>
  );
}

function GraphDetail({
  node,
  cluster,
  onClose,
  onOpen,
}: {
  node: GraphNode;
  cluster: string;
  onClose: () => void;
  onOpen: () => void;
}) {
  return (
    <aside className="graph-detail">
      <div className="gd-head">
        <span className="gd-kind">{TYPE_LABELS[node.type] ?? node.type}</span>
        <button className="gd-close" onClick={onClose} aria-label="关闭详情">
          ×
        </button>
      </div>
      <h3 className="gd-title">{node.title}</h3>
      <dl className="gd-meta">
        <div>
          <dt>空间</dt>
          <dd>{node.spaceName}</dd>
        </div>
        <div>
          <dt>主题簇</dt>
          <dd>{cluster || "—"}</dd>
        </div>
        <div>
          <dt>连接</dt>
          <dd>{node.degree}</dd>
        </div>
        <div>
          <dt>分块</dt>
          <dd>{node.chunks}</dd>
        </div>
      </dl>
      <p className="gd-summary">{node.summary?.trim() || "暂无摘要。"}</p>
      <button className="btn btn-sm gd-open" onClick={onOpen}>
        打开页面
      </button>
    </aside>
  );
}

function GraphLegend({
  data,
  colors,
  focus,
  open,
  onToggle,
  onFocus,
}: {
  data: GraphPayload;
  colors: Map<string, string>;
  focus: string | null;
  open: boolean;
  onToggle: () => void;
  onFocus: (id: string | null) => void;
}) {
  const clusters = [...data.clusters].sort((a, b) => b.size - a.size || a.id.localeCompare(b.id)).slice(0, 12);
  return (
    <div className={`graph-legend ${open ? "on" : ""}`}>
      <button className="graph-legend-toggle" type="button" onClick={onToggle} aria-expanded={open}>
        主题图例 {clusters.length}
      </button>
      <div className="graph-legend-body">
        {clusters.map((cluster) => (
          <button
            key={cluster.id}
            className={`graph-cluster ${focus === cluster.id ? "on" : ""}`}
            onClick={() => onFocus(focus === cluster.id ? null : cluster.id)}
            title={`${cluster.size} 页`}
          >
            <i className="gc-dot" style={{ background: colors.get(cluster.id) }} />
            {cluster.label}
            <span>{cluster.size}</span>
          </button>
        ))}
      </div>
    </div>
  );
}