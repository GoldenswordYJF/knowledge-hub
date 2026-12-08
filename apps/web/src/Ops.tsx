import { useEffect, useState } from "react";
import {
  api,
  ApiError,
  fmtTime,
  type AdminHealth,
  type Backup,
  type HealthCheck,
  type SettingChange,
  type SystemSettings,
} from "./api";

function errText(err: unknown) {
  return err instanceof ApiError ? `${err.code}：${err.message}` : String(err);
}

const SETTING_LABELS: Record<string, string> = {
  registration: "注册开关",
  "upload.max_mb": "上传上限",
  "retention.days": "保留天数",
  "public.require_approval": "公开页审批",
  "crawl.whitelist": "抓取白名单",
  "graph.cross_space": "图谱跨空间",
};

function settingValue(key: string, v: unknown): string {
  if (key === "upload.max_mb" && typeof v === "number") return `${v} MB`;
  if (key === "retention.days" && typeof v === "number") return `${v} 天`;
  if (typeof v === "boolean") return v ? "开启" : "关闭";
  if (Array.isArray(v)) return v.length ? v.join("、") : "（空）";
  if (v === "closed") return "仅邀请";
  if (v === "open") return "开放注册";
  return String(v ?? "—");
}

function parseWhitelist(text: string): string[] {
  return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

type SettingsDraft = {
  registration: "closed" | "open";
  maxMb: string;
  days: string;
  requireApproval: boolean;
  whitelist: string;
  crossSpace: boolean;
};

export function SettingsView({ notify }: { notify: (t: string, err?: boolean) => void }) {
  const [view, setView] = useState<SystemSettings | null>(null);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [confirm, setConfirm] = useState<SettingChange[] | null>(null);
  const [busy, setBusy] = useState(false);

  const toDraft = (s: SystemSettings): SettingsDraft => ({
    registration: s.registration,
    maxMb: String(s.upload.maxMb),
    days: String(s.retention.days),
    requireApproval: s.public.requireApproval,
    whitelist: s.crawl.whitelist.join("\n"),
    crossSpace: s.graph.crossSpace,
  });
  const load = () =>
    api<SystemSettings>("/admin/settings")
      .then((s) => {
        setView(s);
        setDraft(toDraft(s));
      })
      .catch((e) => notify(errText(e), true));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const preview = () => {
    if (!view || !draft) return;
    const maxMb = Number(draft.maxMb);
    const days = Number(draft.days);
    if (!Number.isInteger(maxMb) || maxMb < 1 || maxMb > 500) return notify("上传上限需为 1–500 的整数", true);
    if (!Number.isInteger(days) || days < 1 || days > 365) return notify("保留天数需为 1–365 的整数", true);
    const list = parseWhitelist(draft.whitelist);
    const changes: SettingChange[] = [];
    if (draft.registration !== view.registration)
      changes.push({ key: "registration", from: view.registration, to: draft.registration });
    if (maxMb !== view.upload.maxMb) changes.push({ key: "upload.max_mb", from: view.upload.maxMb, to: maxMb });
    if (days !== view.retention.days) changes.push({ key: "retention.days", from: view.retention.days, to: days });
    if (draft.requireApproval !== view.public.requireApproval)
      changes.push({ key: "public.require_approval", from: view.public.requireApproval, to: draft.requireApproval });
    if (JSON.stringify(list) !== JSON.stringify(view.crawl.whitelist))
      changes.push({ key: "crawl.whitelist", from: view.crawl.whitelist, to: list });
    if (draft.crossSpace !== view.graph.crossSpace)
      changes.push({ key: "graph.cross_space", from: view.graph.crossSpace, to: draft.crossSpace });
    if (!changes.length) return notify("没有变更");
    setConfirm(changes);
  };

  const save = async () => {
    if (!draft || !confirm?.length) return;
    const changed = new Set(confirm.map((c) => c.key));
    const body: Record<string, unknown> = {};
    if (changed.has("registration")) body.registration = draft.registration;
    if (changed.has("upload.max_mb")) body.upload = { maxMb: Number(draft.maxMb) };
    if (changed.has("retention.days")) body.retention = { days: Number(draft.days) };
    if (changed.has("public.require_approval")) body.public = { requireApproval: draft.requireApproval };
    if (changed.has("crawl.whitelist")) body.crawl = { whitelist: parseWhitelist(draft.whitelist) };
    if (changed.has("graph.cross_space")) body.graph = { crossSpace: draft.crossSpace };
    setBusy(true);
    try {
      const r = await api<SystemSettings & { changes: SettingChange[] }>("/admin/settings", { method: "PATCH", body });
      notify(`已保存 ${r.changes.length} 项，立即生效`);
      setConfirm(null);
      await load();
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>系统设置</h1>
      <p className="hint">保存前展示变更摘要；保存即生效（上传上限对下一次上传生效，保留策略对下一次清理生效）。</p>
      {!draft || !view ? (
        <div className="empty">加载中…</div>
      ) : (
        <>
          <div className="form-grid" style={{ padding: 0 }}>
            <label className="field"><span>注册开关</span>
              <select value={draft.registration} onChange={(e) => setDraft({ ...draft, registration: e.target.value as "closed" | "open" })}>
                <option value="closed">仅邀请</option>
                <option value="open">开放注册</option>
              </select>
            </label>
            <label className="field"><span>上传上限（MB，1–500）</span>
              <input type="number" min={1} max={500} value={draft.maxMb} onChange={(e) => setDraft({ ...draft, maxMb: e.target.value })} />
            </label>
            <label className="field"><span>回收站保留（天，1–365）</span>
              <input type="number" min={1} max={365} value={draft.days} onChange={(e) => setDraft({ ...draft, days: e.target.value })} />
            </label>
            <label className="field"><span>公开页面需审批</span>
              <select value={draft.requireApproval ? "yes" : "no"} onChange={(e) => setDraft({ ...draft, requireApproval: e.target.value === "yes" })}>
                <option value="yes">需要审批</option>
                <option value="no">直接发布</option>
              </select>
            </label>
            <label className="field"><span>图谱跨空间关联</span>
              <select value={draft.crossSpace ? "yes" : "no"} onChange={(e) => setDraft({ ...draft, crossSpace: e.target.value === "yes" })}>
                <option value="no">仅同空间</option>
                <option value="yes">跨空间</option>
              </select>
            </label>
            <label className="field wide"><span>链接抓取白名单（每行一个域名/前缀，M1 仅存储）</span>
              <textarea rows={4} value={draft.whitelist} onChange={(e) => setDraft({ ...draft, whitelist: e.target.value })} />
            </label>
          </div>
          <div className="toolbar">
            <button className="btn btn-primary" disabled={busy} onClick={preview}>保存</button>
            <button className="btn btn-sm" disabled={busy} onClick={() => setDraft(toDraft(view))}>重置</button>
            <span className="hint">上传上限更新于 {fmtTime(view.updatedAt["upload.max_mb"])}；保留策略更新于 {fmtTime(view.updatedAt["retention.days"])}</span>
          </div>
        </>
      )}

      {confirm && (
        <div className="modal-mask" onClick={() => setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head"><h3>确认变更（{confirm.length} 项）</h3><button className="btn btn-ghost btn-sm" onClick={() => setConfirm(null)}>关闭</button></div>
            <table className="table" style={{ margin: 0 }}>
              <thead><tr><th>参数</th><th>原值</th><th>新值</th></tr></thead>
              <tbody>
                {confirm.map((c) => (
                  <tr key={c.key}>
                    <td>{SETTING_LABELS[c.key] ?? c.key}</td>
                    <td>{settingValue(c.key, c.from)}</td>
                    <td><b>{settingValue(c.key, c.to)}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="form-actions">
              <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>保存并生效</button>
              <button className="btn" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function HealthView({ notify }: { notify: (t: string, err?: boolean) => void }) {
  const [health, setHealth] = useState<AdminHealth | null>(null);
  const load = () =>
    api<AdminHealth>("/admin/health")
      .then((h) => setHealth(h))
      .catch((e) => notify(errText(e), true));
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const badge = (ok: boolean) => <span className={`badge ${ok ? "badge-ok" : "badge-danger"}`}>{ok ? "正常" : "异常"}</span>;
  const detail = (c: HealthCheck, extra?: string) => (
    <span className="hint">{[extra, typeof c.ms === "number" ? `${c.ms} ms` : "", c.error ? String(c.error) : ""].filter(Boolean).join(" · ")}</span>
  );

  return (
    <>
      <h1>健康</h1>
      <p className="hint">每 15 秒自动刷新；DB 不可用判定为 down，其余依赖异常为 degraded。</p>
      {!health ? (
        <div className="empty">加载中…</div>
      ) : (
        <>
          <div className="toolbar">
            <span className={`badge ${health.status === "ok" ? "badge-ok" : health.status === "degraded" ? "badge-warn" : "badge-danger"}`}>{health.status}</span>
            <span className="hint">采集于 {fmtTime(health.ts)} · API 运行 {Math.round(health.uptimeSec / 60)} 分钟</span>
            <button className="btn btn-sm" onClick={() => void load()}>刷新</button>
          </div>
          {!!health.warnings.length && (
            <div className="hint" style={{ color: "#b54708", marginBottom: 10 }}>告警：{health.warnings.join("；")}</div>
          )}
          <table className="table">
            <thead><tr><th>依赖</th><th>状态</th><th>详情</th></tr></thead>
            <tbody>
              <tr><td>数据库</td><td>{badge(health.checks.db.ok)}</td><td>{detail(health.checks.db)}</td></tr>
              <tr><td>Redis</td><td>{badge(health.checks.redis.ok)}</td><td>{detail(health.checks.redis)}</td></tr>
              <tr><td>对象存储</td><td>{badge(health.checks.storage.ok)}</td>
                <td>{detail(health.checks.storage, `${health.checks.storage.driver ?? ""}${typeof health.checks.storage.freeBytes === "number" ? ` · 剩余 ${fmtBytes(health.checks.storage.freeBytes)}` : ""}`)}</td></tr>
              <tr><td>对话模型 8080</td><td>{badge(health.checks.chat.ok)}</td>
                <td>{detail(health.checks.chat, typeof health.checks.chat.models === "number" ? `${health.checks.chat.models} 个模型` : "")}</td></tr>
              <tr><td>嵌入服务 8081</td><td>{badge(health.checks.embed.ok)}</td>
                <td>{detail(health.checks.embed, typeof health.checks.embed.models === "number" ? `${health.checks.embed.models} 个模型` : "")}</td></tr>
              <tr><td>摄取队列</td><td>{badge(health.checks.queue.ok && health.checks.queue.backlog <= 50)}</td>
                <td>
                  <span className={`badge ${health.checks.queue.backlog > 50 ? "badge-warn" : "badge-soft"}`}>积压 {health.checks.queue.backlog}</span>{" "}
                  <span className="hint">
                    等待 {health.checks.queue.counts.waiting ?? 0} · 处理中 {health.checks.queue.counts.active ?? 0} · 失败 {health.checks.queue.counts.failed ?? 0} · 延迟 {health.checks.queue.counts.delayed ?? 0}
                  </span>
                </td></tr>
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

function fmtBytes(n: number | undefined): string {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function BackupsView({ notify }: { notify: (t: string, err?: boolean) => void }) {
  const [rows, setRows] = useState<Backup[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api<Backup[]>("/admin/backups")
      .then((r) => setRows(r))
      .catch((e) => notify(errText(e), true));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!rows.some((r) => r.status === "running")) return;
    const t = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(t);
  }, [rows]);

  const create = async () => {
    setBusy(true);
    try {
      await api("/admin/backups", { method: "POST", body: { kind: "manual" } });
      notify("备份已入队");
      await load();
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const running = rows.some((r) => r.status === "running");
  const lastSuccess = rows.find((r) => r.status === "success");
  return (
    <>
      <h1>备份</h1>
      <p className="hint">
        pg_dump + 对象镜像 + manifest（页面/块/对象计数）。升级前须有成功的 pre_upgrade 备份；恢复为离线脚本：
        <code> bash tools/restore-drill.sh --backup &lt;id&gt;</code>。
      </p>
      <div className="toolbar">
        <button className="btn btn-primary btn-sm" disabled={busy || running} onClick={() => void create()}>
          {running ? "备份进行中…" : "立即备份"}
        </button>
        <button className="btn btn-sm" onClick={() => void load()}>刷新</button>
        <span className="hint">
          最近成功：{lastSuccess ? `${fmtTime(lastSuccess.finishedAt)} · ${lastSuccess.id.slice(0, 8)}…` : "无"}
        </span>
      </div>
      <table className="table">
        <thead><tr><th>开始</th><th>类型</th><th>状态</th><th>大小</th><th>页面/块/对象</th><th>耗时</th><th>发起人</th></tr></thead>
        <tbody>
          {rows.map((b) => {
            const m = b.manifest ?? {};
            const size = (m.database?.bytes ?? 0) + (m.objects?.bytes ?? 0);
            const sec = b.finishedAt ? Math.max(0, Math.round((new Date(b.finishedAt).getTime() - new Date(b.startedAt).getTime()) / 1000)) : null;
            return (
              <tr key={b.id}>
                <td>{fmtTime(b.startedAt)}<div className="hint" style={{ fontSize: 11 }} title={b.id}>{b.id.slice(0, 8)}…</div></td>
                <td>{b.kind}</td>
                <td>
                  <span className={`badge ${b.status === "success" ? "badge-ok" : b.status === "failed" ? "badge-danger" : "badge-warn"}`}>{b.status}</span>
                  {b.errorMessage && <div className="hint" style={{ color: "#b42318", fontSize: 11 }}>{b.errorMessage}</div>}
                </td>
                <td>{b.status === "success" ? fmtBytes(size) : "—"}</td>
                <td>{b.status === "success" ? `${m.counts?.pages ?? "—"} / ${m.counts?.chunks ?? "—"} / ${m.objects?.files ?? "—"}` : "—"}</td>
                <td>{sec === null ? "—" : sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`}</td>
                <td>{b.creator?.name ?? "—"}</td>
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={7} className="empty">还没有备份</td></tr>}
        </tbody>
      </table>
    </>
  );
}