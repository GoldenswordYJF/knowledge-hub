import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  ApiError,
  fmtBytes,
  fmtTime,
  type Approval,
  type ApprovalOptions,
  type Job,
  type ListEnvelope,
  type PageNode,
  type Provider,
  type Route,
  type Space,
  type TrashItem,
  type User,
} from "./api";
import { useAuth } from "./auth";
import { CATEGORIES, categoryOf } from "./categories";
import { TopBar } from "./components/TopBar";
import { CloseIcon } from "./components/Icons";
import { BackupsView, HealthView, SettingsView } from "./Ops";

const CATEGORY_LABEL: Record<string, string> = {
  ...Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label])),
  folder: "文件夹",
};

type Tab =
  | "spaces"
  | "jobs"
  | "docs"
  | "approvals"
  | "providers"
  | "routes"
  | "users"
  | "settings"
  | "health"
  | "backups";

const TABS: Tab[] = ["spaces", "jobs", "docs", "approvals", "providers", "routes", "users", "settings", "health", "backups"];

export function Admin() {
  const { me } = useAuth();
  const sys = !!me?.user.isSystemAdmin;
  const [tab, setTab] = useState<Tab>(() => {
    const q = new URLSearchParams(window.location.search).get("tab") as Tab | null;
    return q && TABS.includes(q) ? q : "jobs";
  });
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const notify = (text: string, err = false) => setToast({ text, err });

  return (
    <div>
      <TopBar mode="admin" />
      <div className="admin-page">
        <nav className="admin-nav">
          <button className={tab === "spaces" ? "on" : ""} onClick={() => setTab("spaces")}>空间</button>
          <button className={tab === "jobs" ? "on" : ""} onClick={() => setTab("jobs")}>任务与索引</button>
          <button className={tab === "docs" ? "on" : ""} onClick={() => setTab("docs")}>文档管理</button>
          <button className={tab === "approvals" ? "on" : ""} onClick={() => setTab("approvals")}>审批</button>
          {sys && <button className={tab === "providers" ? "on" : ""} onClick={() => setTab("providers")}>模型与嵌入</button>}
          {sys && <button className={tab === "routes" ? "on" : ""} onClick={() => setTab("routes")}>路由参数</button>}
          {sys && <button className={tab === "users" ? "on" : ""} onClick={() => setTab("users")}>用户</button>}
          {sys && <button className={tab === "settings" ? "on" : ""} onClick={() => setTab("settings")}>系统设置</button>}
          {sys && <button className={tab === "health" ? "on" : ""} onClick={() => setTab("health")}>健康</button>}
          {sys && <button className={tab === "backups" ? "on" : ""} onClick={() => setTab("backups")}>备份</button>}
          {!sys && <div className="hint" style={{ padding: "12px" }}>空间管理员仅可管理本空间文档、任务与审批。</div>}
        </nav>
        <main className="admin-main">
          {tab === "spaces" && <SpacesView sys={sys} notify={notify} />}
          {tab === "jobs" && <JobsView spaces={me?.spaces ?? []} sys={sys} notify={notify} />}
          {tab === "docs" && <DocsView spaces={me?.spaces ?? []} notify={notify} />}
          {tab === "approvals" && <ApprovalsView sys={sys} notify={notify} />}
          {tab === "providers" && sys && <ProvidersView notify={notify} />}
          {tab === "routes" && sys && <RoutesView notify={notify} />}
          {tab === "users" && sys && <UsersView selfId={me?.user.id ?? ""} notify={notify} />}
          {tab === "settings" && sys && <SettingsView notify={notify} />}
          {tab === "health" && sys && <HealthView notify={notify} />}
          {tab === "backups" && sys && <BackupsView notify={notify} />}
        </main>
      </div>
      {toast && <div className={`toast ${toast.err ? "err" : ""}`}>{toast.text}</div>}
    </div>
  );
}

function errText(err: unknown) {
  return err instanceof ApiError ? `${err.code}：${err.message}` : String(err);
}

function JobsView({
  spaces,
  sys,
  notify,
}: {
  spaces: Space[];
  sys: boolean;
  notify: (t: string, err?: boolean) => void;
}) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [spaceId, setSpaceId] = useState(spaces[0]?.id ?? "");
  const load = () =>
    api<{ items: Job[] }>("/jobs?limit=30")
      .then((r) => setJobs(r.items))
      .catch((e) => notify(errText(e), true));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rebuild = async (scope: "space" | "all") => {
    try {
      await api("/admin/index/rebuild", {
        method: "POST",
        body: scope === "all" ? { scope } : { scope, spaceId },
      });
      notify(scope === "all" ? "已提交全库重建" : "已提交空间重建");
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  return (
    <>
      <h1>任务与索引</h1>
      <p className="hint">每页只保留一个活跃任务；重建会写暂存版本，完成后原子翻转。</p>
      <div className="toolbar">
        <button className="btn btn-sm" onClick={() => void load()}>刷新</button>
        <select className="input" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
          {spaces.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <button className="btn btn-sm" disabled={!spaceId} onClick={() => void rebuild("space")}>重建该空间索引</button>
        {sys && <button className="btn btn-sm btn-danger" onClick={() => void rebuild("all")}>重建全库索引</button>}
      </div>
      <table className="table">
        <thead>
          <tr><th>文档</th><th>类型</th><th>状态</th><th>尝试</th><th>创建</th><th>结束</th><th>错误</th></tr>
        </thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id}>
              <td>
                <a href={`/pages/${j.pageId}`}>{j.page?.title ?? "（页面已删除）"}</a>
                <div className="hint" style={{ fontSize: 11 }} title={j.id}>{j.id.slice(0, 8)}…</div>
              </td>
              <td>{j.kind}</td>
              <td><span className={`badge ${j.status === "ready" ? "badge-ok" : j.status === "failed" ? "badge-danger" : "badge-warn"}`}>{j.status}</span></td>
              <td>{j.attempts}</td>
              <td>{fmtTime(j.createdAt)}</td>
              <td>{fmtTime(j.finishedAt)}</td>
              <td style={{ color: "#b42318", maxWidth: 260 }}>{j.errorMessage ?? j.errorCode ?? "—"}</td>
            </tr>
          ))}
          {!jobs.length && <tr><td colSpan={7} className="empty">暂无任务</td></tr>}
        </tbody>
      </table>
    </>
  );
}

const DOC_RANGES: Array<{ id: string; label: string; days: number }> = [
  { id: "all", label: "全部时间", days: 0 },
  { id: "7d", label: "最近 7 天", days: 7 },
  { id: "30d", label: "最近 30 天", days: 30 },
  { id: "90d", label: "最近 90 天", days: 90 },
  { id: "1y", label: "最近 1 年", days: 365 },
];

function docCategoryOf(node: PageNode): string {
  return node.type === "folder" ? "folder" : categoryOf(node);
}

function inDocRange(node: PageNode, rangeId: string): boolean {
  const conf = DOC_RANGES.find((r) => r.id === rangeId);
  if (!conf || conf.days === 0) return true;
  const stamp = node.updatedAt ?? node.createdAt;
  if (!stamp) return true;
  return Date.now() - new Date(stamp).getTime() <= conf.days * 86400000;
}

function DocsView({ spaces, notify }: { spaces: Space[]; notify: (t: string, err?: boolean) => void }) {
  const [spaceId, setSpaceId] = useState(spaces[0]?.id ?? "");
  const [view, setView] = useState<"live" | "trash">("live");
  const [pages, setPages] = useState<PageNode[]>([]);
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const [cat, setCat] = useState("all");
  const [range, setRange] = useState("all");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState<"suggest" | "save" | null>(null);
  const [renameHint, setRenameHint] = useState("");

  const load = async (id: string) => {
    setBusy(true);
    setSel(new Set());
    try {
      const out: PageNode[] = [];
      const walk = async (parentId: string | null): Promise<void> => {
        let cursor: string | null = null;
        do {
          const r: ListEnvelope<PageNode> = await api<ListEnvelope<PageNode>>(
            `/spaces/${id}/pages?limit=100${parentId ? `&parentId=${parentId}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          );
          for (const row of r.items) {
            out.push(row);
            await walk(row.id);
          }
          cursor = r.hasMore ? r.nextCursor : null;
        } while (cursor);
      };
      await walk(null);
      setPages(out);
      setTrash(await api<TrashItem[]>(`/spaces/${id}/trash`));
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (spaceId) void load(spaceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceId]);

  const rebuild = async (pageId: string) => {
    try {
      await api(`/admin/pages/${pageId}/rebuild-index`, { method: "POST", body: { scope: "page", pageId } });
      notify("已提交单页重建");
    } catch (e) {
      notify(errText(e), true);
    }
  };

  const openRename = (p: PageNode) => {
    setRenaming({ id: p.id, title: p.title });
    setNameDraft(p.title);
    setRenameHint("");
  };

  const closeRename = () => {
    if (renameBusy) return;
    setRenaming(null);
    setRenameHint("");
  };

  const suggestName = async () => {
    if (!renaming || renameBusy) return;
    setRenameBusy("suggest");
    setRenameHint("");
    try {
      const r = await api<{ title: string; changed: boolean; model: string }>("/ai/suggest-title", {
        method: "POST",
        body: { pageId: renaming.id },
      });
      setNameDraft(r.title);
      setRenameHint(`AI 推荐（${r.model}）${r.changed ? "" : "：与原题一致"}`);
    } catch (e) {
      setRenameHint(errText(e));
    } finally {
      setRenameBusy(null);
    }
  };

  const saveRename = async () => {
    if (!renaming || renameBusy) return;
    const title = nameDraft.trim();
    if (!title) {
      setRenameHint("标题不能为空");
      return;
    }
    if (title === renaming.title) {
      setRenaming(null);
      return;
    }
    setRenameBusy("save");
    try {
      await api(`/pages/${renaming.id}`, { method: "PATCH", body: { title } });
      notify(`已重命名为「${title}」`);
      setRenaming(null);
      await load(spaceId);
    } catch (e) {
      setRenameHint(errText(e));
    } finally {
      setRenameBusy(null);
    }
  };

  const liveRows = useMemo(
    () => pages.filter((p) => (cat === "all" || docCategoryOf(p) === cat) && inDocRange(p, range)),
    [pages, cat, range],
  );
  const visibleIds = view === "live" ? liveRows.map((p) => p.id) : trash.map((t) => t.id);
  const catKeys = useMemo(() => {
    const keys = ["all", ...new Set(pages.map(docCategoryOf))];
    return keys.map((k) => ({ id: k, label: k === "all" ? "全部类型" : k === "folder" ? "文件夹" : CATEGORY_LABEL[k] ?? k }));
  }, [pages]);

  const toggleOne = (id: string) =>
    setSel((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const runBulk = async (path: string, ids: string[], done: (r: Record<string, unknown>) => string) => {
    if (!ids.length) return;
    setBusy(true);
    try {
      const r = await api<Record<string, unknown>>(path, { method: "POST", body: { ids } });
      notify(done(r));
      await load(spaceId);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const deleteIds = (ids: string[]) => {
    if (!ids.length) return;
    const one = ids.length === 1;
    if (
      !window.confirm(
        `确认删除选中的 ${ids.length} 个文档？\n文档及其子文档将移入回收站，可在回收站恢复；超过保留期后由后台自动彻底删除。`,
      )
    )
      return;
    void runBulk(`/spaces/${spaceId}/pages/bulk-delete`, ids, (r) =>
      `已移入回收站：${r.roots} 项${one ? "" : ` / 连带 ${Number(r.affected) - Number(r.roots)} 个子文档`}`,
    );
  };

  const restoreIds = (ids: string[]) =>
    void runBulk("/pages/bulk-restore", ids, (r) => {
      const skipped = (r.skipped as string[] | undefined)?.length ?? 0;
      return `已恢复 ${r.restored} 篇${skipped ? `；${skipped} 项需先恢复其上层文档` : ""}`;
    });

  const purgeIds = (ids: string[]) => {
    if (!ids.length) return;
    if (!window.confirm(`确认彻底删除选中的 ${ids.length} 项？\n该操作不可恢复：正文、索引分块与原文件字节都会一并清除。`)) return;
    void runBulk("/pages/bulk-purge", ids, (r) => `已彻底删除 ${r.deletedPages} 篇，清理对象 ${r.objectsRemoved} 个`);
  };

  const applyFilter = (nextCat: string, nextRange: string) => {
    const keep = new Set(
      pages
        .filter((p) => (nextCat === "all" || docCategoryOf(p) === nextCat) && inDocRange(p, nextRange))
        .map((p) => p.id),
    );
    setSel((prev) => new Set([...prev].filter((id) => keep.has(id))));
  };

  const hit = visibleIds.filter((id) => sel.has(id)).length;
  const allSelected = visibleIds.length > 0 && hit === visibleIds.length;

  return (
    <>
      <h1>文档管理</h1>
      <div className="toolbar">
        <select className="input" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
          {spaces.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <span className="seg">
          <button className={view === "live" ? "on" : ""} onClick={() => { setView("live"); setSel(new Set()); }}>在库</button>
          <button className={view === "trash" ? "on" : ""} onClick={() => { setView("trash"); setSel(new Set()); }}>
            回收站{trash.length ? `（${trash.length}）` : ""}
          </button>
        </span>
        {view === "live" && (
          <>
            <select className="input" value={cat} onChange={(e) => { setCat(e.target.value); applyFilter(e.target.value, range); }}>
              {catKeys.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
            <select className="input" value={range} onChange={(e) => { setRange(e.target.value); applyFilter(cat, e.target.value); }}>
              {DOC_RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
          </>
        )}
        <button className="btn btn-sm" onClick={() => spaceId && void load(spaceId)} disabled={busy}>刷新</button>
      </div>
      <div className="sel-bar">
        <button className="btn btn-ghost btn-sm" onClick={() => setSel(new Set(visibleIds))}>全选</button>
        <button className="btn btn-ghost btn-sm" onClick={() => setSel(new Set())}>全不选</button>
        <span className="sel-count">
          已选 {hit} / {visibleIds.length}
        </span>
        {view === "live" ? (
          <button className="btn btn-danger btn-sm" disabled={!hit || busy} onClick={() => deleteIds([...sel])}>
            删除选中
          </button>
        ) : (
          <>
            <button className="btn btn-sm" disabled={!hit || busy} onClick={() => restoreIds([...sel])}>恢复选中</button>
            <button className="btn btn-danger btn-sm" disabled={!hit || busy} onClick={() => purgeIds([...sel])}>彻底删除</button>
          </>
        )}
      </div>
      {view === "live" ? (
        <table className="table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  className="tree-check"
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = hit > 0 && !allSelected;
                  }}
                  onChange={() => setSel(allSelected ? new Set() : new Set(visibleIds))}
                />
              </th>
              <th>标题</th><th>格式</th><th>状态</th><th>更新</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {liveRows.map((p) => (
              <tr key={p.id}>
                <td><input type="checkbox" className="tree-check" checked={sel.has(p.id)} onChange={() => toggleOne(p.id)} /></td>
                <td><a href={`/pages/${p.id}`}>{p.title}</a></td>
                <td>{CATEGORY_LABEL[docCategoryOf(p)] ?? docCategoryOf(p)}</td>
                <td><span className={`badge ${p.status === "published" ? "badge-ok" : "badge-warn"}`}>{p.status}</span></td>
                <td>{fmtTime(p.updatedAt ?? p.createdAt)}</td>
                <td>
                  <button className="btn btn-ghost btn-sm" onClick={() => openRename(p)}>重命名</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => void rebuild(p.id)}>重建索引</button>
                  <button className="btn btn-danger btn-sm" onClick={() => deleteIds([p.id])}>删除</button>
                </td>
              </tr>
            ))}
            {!liveRows.length && <tr><td colSpan={6} className="empty">{busy ? "载入中…" : "该筛选条件下没有文档"}</td></tr>}
          </tbody>
        </table>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  className="tree-check"
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = hit > 0 && !allSelected;
                  }}
                  onChange={() => setSel(allSelected ? new Set() : new Set(visibleIds))}
                />
              </th>
              <th>标题</th><th>删除时间</th><th>还剩</th><th>篇数</th><th>大小</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {trash.map((t) => (
              <tr key={t.id}>
                <td><input type="checkbox" className="tree-check" checked={sel.has(t.id)} onChange={() => toggleOne(t.id)} /></td>
                <td>{t.title}</td>
                <td>{fmtTime(t.deletedAt)}</td>
                <td>{Math.max(0, Math.ceil((new Date(t.purgeAt).getTime() - Date.now()) / 86400000))} 天</td>
                <td>{t.subtreeDocs}</td>
                <td>{fmtBytes(t.bytes)}</td>
                <td>
                  <button className="btn btn-sm" onClick={() => restoreIds([t.id])}>恢复</button>
                  <button className="btn btn-danger btn-sm" onClick={() => purgeIds([t.id])}>彻底删除</button>
                </td>
              </tr>
            ))}
            {!trash.length && <tr><td colSpan={7} className="empty">回收站是空的</td></tr>}
          </tbody>
        </table>
      )}
      <p className="hint">回收站内容在保留期内可恢复；到期后由后台 Worker 自动彻底删除（保留天数见系统设置）。</p>
      {renaming && (
        <div className="modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) closeRename(); }}>
          <form
            className="modal rename-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="重命名文档"
            onSubmit={(e) => { e.preventDefault(); void saveRename(); }}
            onKeyDown={(e) => { if (e.key === "Escape") closeRename(); }}
          >
            <div className="modal-head">
              <h3>重命名文档</h3>
              <button type="button" className="btn btn-ghost btn-sm icon-btn" onClick={closeRename} disabled={!!renameBusy} aria-label="关闭">
                <CloseIcon size={16} />
              </button>
            </div>
            <div className="rename-body">
              <input
                className="input"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                maxLength={200}
                autoFocus
                aria-label="新标题"
              />
              <div className="rename-actions">
                <button type="button" className="btn btn-sm" onClick={() => void suggestName()} disabled={!!renameBusy}>
                  {renameBusy === "suggest" ? "总结中…" : "AI 推荐名字"}
                </button>
                <span className="hint">{renameHint || "AI 会阅读正文，给出不超过 24 字的标题"}</span>
              </div>
              <span className="hint">原标题：{renaming.title}</span>
            </div>
            <div className="form-actions">
              <button type="button" className="btn btn-ghost" onClick={closeRename} disabled={!!renameBusy}>取消</button>
              <button type="submit" className="btn btn-primary" disabled={!!renameBusy || !nameDraft.trim()}>
                {renameBusy === "save" ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

const APPROVAL_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: "待审批", cls: "badge-warn" },
  approved: { label: "已通过", cls: "badge-ok" },
  rejected: { label: "已驳回", cls: "badge-danger" },
  cancelled: { label: "已取消", cls: "" },
  revoked: { label: "已收回", cls: "badge-danger" },
  expired: { label: "已过期", cls: "" },
};

function ApprovalsView({ sys, notify }: { sys: boolean; notify: (t: string, err?: boolean) => void }) {
  const { me } = useAuth();
  const [items, setItems] = useState<Approval[]>([]);
  const [opts, setOpts] = useState<ApprovalOptions | null>(null);
  const [filter, setFilter] = useState<"todo" | "mine" | "done">("todo");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    spaceId: "",
    providerId: "",
    model: "",
    purposes: ["chat"] as string[],
    validDays: 90,
    comment: "",
  });

  const load = useCallback(async () => {
    try {
      const q = filter === "todo" ? "?status=pending" : filter === "mine" ? "?mine=1" : "";
      const r = await api<{ items: Approval[] }>(`/approvals${q}`);
      setItems(filter === "done" ? r.items.filter((x) => x.status !== "pending") : r.items);
    } catch (e) {
      notify(errText(e), true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api<ApprovalOptions>("/approvals/options")
      .then((o) => {
        setOpts(o);
        setForm((f) => ({
          ...f,
          spaceId: f.spaceId || o.spaces[0]?.id || "",
          providerId: f.providerId || o.providers[0]?.id || "",
          model: f.model || o.providers[0]?.models[0] || "",
        }));
      })
      .catch(() => {
        /* 无审批权限时不展示申请表单 */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const provider = opts?.providers.find((p) => p.id === form.providerId);

  const create = async () => {
    if (!form.spaceId || !form.providerId || !form.model.trim() || form.purposes.length === 0) {
      notify("请选择空间、Provider 与模型，并至少勾选一个用途", true);
      return;
    }
    setBusy(true);
    try {
      await api<Approval>("/approvals", {
        method: "POST",
        body: {
          type: "cloud_model",
          targetType: "space",
          targetId: form.spaceId,
          payload: {
            providerId: form.providerId,
            model: form.model.trim(),
            purposes: form.purposes,
            ...(form.comment.trim() ? { note: form.comment.trim() } : {}),
          },
          validDays: form.validDays,
          ...(form.comment.trim() ? { comment: form.comment.trim() } : {}),
        },
      });
      notify("审批申请已提交");
      setForm((f) => ({ ...f, comment: "" }));
      setFilter("mine");
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (a: Approval, action: "approve" | "reject" | "cancel" | "revoke") => {
    let comment = "";
    if (action === "reject") {
      comment = (window.prompt("驳回意见（必填）") ?? "").trim();
      if (!comment) return;
    } else if (action === "approve" || action === "revoke") {
      if (!window.confirm(`确认${action === "approve" ? "通过" : "收回"}该云端模型审批？`)) return;
    } else if (!window.confirm("确认取消这条申请？")) {
      return;
    }
    setBusy(true);
    try {
      await api(`/approvals/${a.id}/${action}`, {
        method: "POST",
        body: comment ? { comment } : {},
      });
      notify(action === "approve" ? "已通过" : action === "reject" ? "已驳回" : action === "cancel" ? "已取消" : "已收回");
      void load();
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const canRevoke = (a: Approval) =>
    sys || me?.spaces.some((s) => s.id === a.targetId && s.myRole === "admin") === true;

  return (
    <>
      <h1>审批中心</h1>
      <p className="hint">
        云端模型按「空间 + 用途 + Provider + 模型 + 有效期」审批；通过后仅在该空间生效，收回或过期立即失效。
      </p>

      {opts && opts.spaces.length > 0 && (
        <div className="card">
          <div className="form-grid">
            <label className="field">
              <span>空间</span>
              <select value={form.spaceId} onChange={(e) => setForm({ ...form, spaceId: e.target.value })}>
                {opts.spaces.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Provider</span>
              <select
                value={form.providerId}
                onChange={(e) => {
                  const p = opts.providers.find((x) => x.id === e.target.value);
                  setForm({ ...form, providerId: e.target.value, model: p?.models[0] ?? "" });
                }}
              >
                {opts.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}{p.cloud ? "（云端）" : "（本地）"}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>模型</span>
              <input
                list="kh-approval-models"
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                placeholder="模型标识"
              />
              <datalist id="kh-approval-models">
                {(provider?.models ?? []).map((m) => <option key={m} value={m} />)}
              </datalist>
            </label>
            <label className="field">
              <span>有效期（天）</span>
              <input
                type="number"
                min={1}
                max={365}
                value={form.validDays}
                onChange={(e) => setForm({ ...form, validDays: Number(e.target.value) || 90 })}
              />
            </label>
            <div className="field wide">
              <span>用途</span>
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                {(opts.purposes.length ? opts.purposes : ["chat", "assist", "organize"]).map((p) => (
                  <label key={p} className="chip" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      checked={form.purposes.includes(p)}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          purposes: e.target.checked ? [...f.purposes, p] : f.purposes.filter((x) => x !== p),
                        }))
                      }
                    />
                    {p}
                  </label>
                ))}
              </div>
            </div>
            <label className="field wide">
              <span>申请说明（可选）</span>
              <input value={form.comment} onChange={(e) => setForm({ ...form, comment: e.target.value })} />
            </label>
          </div>
          <div className="form-actions">
            <button className="btn btn-primary" onClick={() => void create()} disabled={busy}>提交云端模型申请</button>
          </div>
        </div>
      )}
      {!opts && <div className="hint">当前账号不是空间管理员，只能查看自己相关的审批。</div>}

      <div className="segmented" style={{ margin: "18px 0 10px" }}>
        <button className={filter === "todo" ? "on" : ""} onClick={() => setFilter("todo")}>待办</button>
        <button className={filter === "mine" ? "on" : ""} onClick={() => setFilter("mine")}>我发起</button>
        <button className={filter === "done" ? "on" : ""} onClick={() => setFilter("done")}>已处理</button>
      </div>

      <table className="table">
        <thead>
          <tr><th>提交</th><th>空间</th><th>申请</th><th>模型</th><th>用途</th><th>状态</th><th>有效期至</th><th>意见</th><th>操作</th></tr>
        </thead>
        <tbody>
          {items.map((a) => {
            const st = APPROVAL_STATUS[a.status] ?? { label: a.status, cls: "" };
            return (
              <tr key={a.id}>
                <td>{fmtTime(a.createdAt)}<div className="hint">{a.requesterName ?? a.requesterEmail}</div></td>
                <td>{a.targetName ?? a.targetId ?? "—"}</td>
                <td>{a.providerName ?? a.payload.providerId ?? "—"}</td>
                <td>{a.payload.model ?? "—"}</td>
                <td>{(a.payload.purposes ?? []).join("/") || "—"}</td>
                <td><span className={`badge ${st.cls}`}>{st.label}</span></td>
                <td>{fmtTime(a.expiresAt)}</td>
                <td>{a.comment || "—"}{a.deciderName ? <div className="hint">{a.deciderName}</div> : null}</td>
                <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {a.status === "pending" && sys && (
                    <>
                      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void decide(a, "approve")}>通过</button>
                      <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void decide(a, "reject")}>驳回</button>
                    </>
                  )}
                  {a.status === "pending" && a.requestedBy === me?.user.id && (
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void decide(a, "cancel")}>取消</button>
                  )}
                  {a.status === "approved" && canRevoke(a) && (
                    <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void decide(a, "revoke")}>收回</button>
                  )}
                </td>
              </tr>
            );
          })}
          {!items.length && <tr><td colSpan={9} className="empty">暂无审批</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function ProvidersView({ notify }: { notify: (t: string, err?: boolean) => void }) {
  const [items, setItems] = useState<Provider[]>([]);
  const [form, setForm] = useState({
    name: "",
    kind: "chat" as "chat" | "embedding" | "rerank",
    baseUrl: "",
    apiKey: "",
    embedModel: "",
    cloud: false,
  });
  const [models, setModels] = useState<Array<{ id: string; contextWindow?: number | null }>>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [canonical, setCanonical] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () =>
    api<Provider[]>("/admin/providers")
      .then(setItems)
      .catch((e) => notify(errText(e), true));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const baseUrlOk = () => {
    if (/^https?:\/\/\S+$/i.test(form.baseUrl.trim())) return true;
    notify("Base URL 需以 http:// 或 https:// 开头（若显示成邮箱，是浏览器自动填充，请手动改回）", true);
    return false;
  };

  const discover = async () => {
    if (!baseUrlOk()) return;
    setBusy(true);
    try {
      const r = await api<{
        models: Array<{ id: string; contextWindow?: number | null }>;
        canonicalBaseUrl: string;
        warnings: string[];
      }>("/admin/providers/discover", {
        method: "POST",
        body: { baseUrl: form.baseUrl, ...(form.apiKey ? { apiKey: form.apiKey } : {}) },
      });
      setModels(r.models);
      setPicked(r.models.map((m) => m.id));
      setCanonical(r.canonicalBaseUrl);
      if (!form.name) setForm((f) => ({ ...f, name: form.baseUrl.replace(/^https?:\/\//, "").slice(0, 30) }));
      notify(`发现 ${r.models.length} 个模型${r.warnings.length ? `（${r.warnings.join(", ")}）` : ""}`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!form.name.trim() || !picked.length) {
      notify("请填写名称并至少选择一个模型", true);
      return;
    }
    if (!baseUrlOk()) return;
    setBusy(true);
    try {
      const r = await api<{ provider: Provider; warnings: string[] }>("/admin/providers", {
        method: "POST",
        body: {
          name: form.name.trim(),
          kind: form.kind,
          baseUrl: canonical || form.baseUrl,
          ...(form.apiKey ? { apiKey: form.apiKey } : {}),
          models: picked,
          ...(form.kind === "embedding" ? { embedModel: form.embedModel || picked[0] } : {}),
          ...(form.cloud ? { cloud: true } : {}),
        },
      });
      notify(`已保存 ${r.provider.name}${r.warnings.length ? `（${r.warnings.join(", ")}）` : ""}`);
      setForm({ name: "", kind: form.kind, baseUrl: "", apiKey: "", embedModel: "", cloud: false });
      setModels([]);
      setPicked([]);
      setCanonical("");
      void load();
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (p: Provider) => {
    try {
      await api(`/admin/providers/${p.id}`, { method: "PATCH", body: { enabled: !p.enabled } });
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  const toggleCloud = async (p: Provider) => {
    try {
      await api(`/admin/providers/${p.id}`, { method: "PATCH", body: { cloud: !p.cloud } });
      notify(p.cloud ? "已改为本地 Provider" : "已改为云端 Provider（调用需空间审批）");
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  const remove = async (p: Provider) => {
    if (
      !window.confirm(
        `删除 Provider「${p.name}」？该操作不可撤销；若仍被模型路由引用，需先到「模型路由」删除对应路由。`,
      )
    )
      return;
    try {
      await api(`/admin/providers/${p.id}`, { method: "DELETE" });
      notify("Provider 已删除");
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  const probe = async (p: Provider) => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; models?: number; warnings: string[]; error?: string }>(
        `/admin/providers/${p.id}/test?refresh=true`,
        { method: "POST" },
      );
      notify(
        r.ok
          ? `连接正常：${r.models ?? 0} 个模型${r.warnings.length ? `（${r.warnings.join(", ")}）` : ""}`
          : `连接失败：${r.error ?? "未知错误"}`,
        !r.ok,
      );
      void load();
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>模型与嵌入</h1>
      <p className="hint">只填 OpenAI 兼容 Base URL（可选 Key），先「获取模型」，再保存；地址与密钥变更会由服务端复探。</p>
      <div className="card">
        <div className="form-grid">
          <label className="field"><span>名称</span><input name="kh-provider-name" autoComplete="off" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="field"><span>用途</span>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as typeof form.kind })}>
              <option value="chat">chat（对话）</option><option value="embedding">embedding（嵌入）</option><option value="rerank">rerank</option>
            </select>
          </label>
          <label className="field wide"><span>Base URL</span>
            <input type="url" inputMode="url" name="kh-provider-base-url" autoComplete="off" spellCheck={false} placeholder="http://172.29.64.1:8080" value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />
          </label>
          <label className="field"><span>API Key（可选）</span>
            <input type="password" name="kh-provider-api-key" autoComplete="new-password" spellCheck={false} value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} />
          </label>
          {form.kind === "embedding" && (
            <label className="field"><span>嵌入模型</span>
              <input name="kh-provider-embed-model" autoComplete="off" spellCheck={false} placeholder="默认取第一个选中的模型" value={form.embedModel} onChange={(e) => setForm({ ...form, embedModel: e.target.value })} />
            </label>
          )}
          {form.kind === "chat" && (
            <label className="field" title="云端 Provider 需按空间 + 用途 + 模型审批后才能被调用">
              <span>云端（需审批）</span>
              <input type="checkbox" checked={form.cloud} onChange={(e) => setForm({ ...form, cloud: e.target.checked })} />
            </label>
          )}
          {models.length > 0 && (
            <div className="field wide">
              <span>模型（发现 {models.length} 个{canonical ? ` · ${canonical}` : ""}）</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {models.map((m) => (
                  <label key={m.id} className="chip" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      checked={picked.includes(m.id)}
                      onChange={(e) =>
                        setPicked((prev) => (e.target.checked ? [...prev, m.id] : prev.filter((x) => x !== m.id)))
                      }
                    />
                    {m.id}
                    {typeof m.contextWindow === "number" && <span className="hint">{m.contextWindow}</span>}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="form-actions">
          <button className="btn" onClick={() => void discover()} disabled={busy || !form.baseUrl.trim()}>获取模型</button>
          <button className="btn btn-primary" onClick={() => void save()} disabled={busy || !picked.length}>保存 Provider</button>
        </div>
      </div>

      <table className="table" style={{ marginTop: 20 }}>
        <thead><tr><th>名称</th><th>用途</th><th>地址</th><th>模型</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>
          {items.map((p) => (
            <tr key={p.id}>
              <td>{p.name}</td>
              <td>{p.kind}{p.cloud && <span className="badge badge-warn" style={{ marginLeft: 6 }}>云端</span>}</td>
              <td><code>{p.discovered.canonicalBaseUrl || p.baseUrl}</code>{!p.discovered.canonicalConfirmed && <span className="badge badge-warn" style={{ marginLeft: 6 }}>地址未验证</span>}</td>
              <td>{p.models.slice(0, 4).join(", ")}{p.models.length > 4 ? "…" : ""}</td>
              <td><span className={`badge ${p.enabled ? "badge-ok" : "badge-danger"}`}>{p.enabled ? "启用" : "停用"}</span></td>
              <td style={{ display: "flex", gap: 6 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => void probe(p)} disabled={busy}>测试</button>
                <button className="btn btn-ghost btn-sm" onClick={() => void toggle(p)}>{p.enabled ? "停用" : "启用"}</button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => void toggleCloud(p)}
                  title="切换后，云端 Provider 的每次调用都要有本空间审批"
                >
                  {p.cloud ? "设为本地" : "设为云端"}
                </button>
                <button className="btn btn-danger btn-sm" onClick={() => void remove(p)}>删除</button>
              </td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={6} className="empty">尚未配置 Provider</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function RoutesView({ notify }: { notify: (t: string, err?: boolean) => void }) {
  const [routes, setRoutes] = useState<Route[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [draft, setDraft] = useState<{ purpose: string; providerId: string; model: string; params: string } | null>(null);

  const load = async () => {
    try {
      const [r, p] = await Promise.all([api<Route[]>("/admin/routes"), api<Provider[]>("/admin/providers")]);
      setRoutes(r);
      setProviders(p);
    } catch (e) {
      notify(errText(e), true);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const remove = async (r: Route) => {
    const impact =
      r.purpose === "chat" ? "删除后全库问答不可用，" : r.purpose === "embedding" ? "删除后检索与索引不可用，" : "";
    if (!window.confirm(`删除用途为 ${r.purpose} 的路由（${r.provider.name} / ${r.model}）？${impact}操作不可撤销。`)) return;
    try {
      await api(`/admin/routes/${r.id}`, { method: "DELETE" });
      notify("路由已删除");
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  const save = async () => {
    if (!draft) return;
    let params: Record<string, unknown> = {};
    try {
      params = draft.params.trim() ? (JSON.parse(draft.params) as Record<string, unknown>) : {};
    } catch {
      notify("参数不是合法 JSON", true);
      return;
    }
    try {
      await api("/admin/routes", {
        method: "PUT",
        body: { purpose: draft.purpose, providerId: draft.providerId, model: draft.model, params },
      });
      notify("路由已保存");
      setDraft(null);
      void load();
    } catch (e) {
      notify(errText(e), true);
    }
  };

  return (
    <>
      <h1>路由参数</h1>
      <p className="hint">M1 仅支持 global；生成参数在路由层配置，不参与模型发现。</p>
      <div className="toolbar">
        <button
          className="btn btn-primary btn-sm"
          onClick={() =>
            setDraft({ purpose: "chat", providerId: providers[0]?.id ?? "", model: providers[0]?.models[0] ?? "", params: '{"temperature":0.2,"max_tokens":1500}' })
          }
        >
          ＋ 配置路由
        </button>
        <button className="btn btn-sm" onClick={() => void load()}>刷新</button>
      </div>
      <table className="table">
        <thead><tr><th>用途</th><th>Provider</th><th>模型</th><th>参数</th><th>操作</th></tr></thead>
        <tbody>
          {routes.map((r) => (
            <tr key={r.id}>
              <td>{r.purpose}</td>
              <td>{r.provider.name}</td>
              <td>{r.model}</td>
              <td><code>{JSON.stringify(r.params ?? {})}</code></td>
              <td>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    setDraft({
                      purpose: r.purpose,
                      providerId: r.providerId,
                      model: r.model,
                      params: JSON.stringify(r.params ?? {}, null, 2),
                    })
                  }
                >
                  编辑
                </button>
                <button className="btn btn-danger btn-sm" onClick={() => void remove(r)}>删除</button>
              </td>
            </tr>
          ))}
          {!routes.length && <tr><td colSpan={5} className="empty">尚未配置路由</td></tr>}
        </tbody>
      </table>

      {draft && (
        <div className="modal-mask" onClick={() => setDraft(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head"><h3>路由配置</h3><button className="btn btn-ghost btn-sm" onClick={() => setDraft(null)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>用途</span>
                <select value={draft.purpose} onChange={(e) => setDraft({ ...draft, purpose: e.target.value })}>
                  {["chat", "assist", "organize", "embedding", "rerank"].map((p) => <option key={p}>{p}</option>)}
                </select>
              </label>
              <label className="field"><span>Provider</span>
                <select
                  value={draft.providerId}
                  onChange={(e) => {
                    const p = providers.find((x) => x.id === e.target.value);
                    setDraft({ ...draft, providerId: e.target.value, model: p?.models[0] ?? draft.model });
                  }}
                >
                  {providers.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.kind}）</option>)}
                </select>
              </label>
              <label className="field"><span>模型</span>
                <select value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })}>
                  {(providers.find((p) => p.id === draft.providerId)?.models ?? [draft.model]).map((m) => <option key={m}>{m}</option>)}
                </select>
              </label>
              <label className="field wide"><span>参数（JSON）</span>
                <textarea rows={6} value={draft.params} onChange={(e) => setDraft({ ...draft, params: e.target.value })} />
              </label>
            </div>
            <div className="form-actions"><button className="btn btn-primary" onClick={() => void save()}>保存</button></div>
          </div>
        </div>
      )}
    </>
  );
}

type AdminUser = User & { status: string; createdAt: string; lastLoginAt: string | null };
type UserUsage = {
  sessions: number;
  deviceSessions: number;
  memberships: number;
  blockers: Array<{ key: string; label: string; count: number }>;
  canDelete: boolean;
};
type AdminUserDetail = AdminUser & { usage: UserUsage };
type UserForm = { name: string; email: string; status: "active" | "disabled"; password: string };

function UsersView({ selfId, notify }: { selfId: string; notify: (t: string, err?: boolean) => void }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [busy, setBusy] = useState(false);
  const [createForm, setCreateForm] = useState<UserForm>({ name: "", email: "", status: "active", password: "" });
  const [editing, setEditing] = useState<AdminUserDetail | null>(null);
  const [editForm, setEditForm] = useState<UserForm>({ name: "", email: "", status: "active", password: "" });
  const [deleting, setDeleting] = useState<AdminUserDetail | null>(null);

  const load = useCallback(() =>
    api<AdminUser[]>("/admin/users")
      .then((r) => setUsers(r))
      .catch((e) => notify(errText(e), true)), [notify]);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const user = await api<AdminUser>("/admin/users", {
        method: "POST",
        body: { name: createForm.name.trim(), email: createForm.email.trim(), password: createForm.password },
      });
      setCreateForm({ name: "", email: "", status: "active", password: "" });
      await load();
      notify(`已创建用户「${user.name}」`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (u: AdminUser) => {
    setBusy(true);
    try {
      await api(`/admin/users/${u.id}`, {
        method: "PATCH",
        body: { status: u.status === "active" ? "disabled" : "active" },
      });
      await load();
      notify(u.status === "active" ? `已停用「${u.name}」并撤销全部会话` : `已启用「${u.name}」`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const openEdit = async (u: AdminUser) => {
    setBusy(true);
    try {
      const detail = await api<AdminUserDetail>(`/admin/users/${u.id}`);
      setEditing(detail);
      setEditForm({ name: detail.name, email: detail.email, status: detail.status as "active" | "disabled", password: "" });
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      await api(`/admin/users/${editing.id}`, {
        method: "PATCH",
        body: {
          name: editForm.name.trim(),
          email: editForm.email.trim(),
          status: editForm.status,
          ...(editForm.password ? { password: editForm.password } : {}),
        },
      });
      setEditing(null);
      await load();
      notify(`已更新用户「${editForm.name.trim()}」`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const openDelete = async (u: AdminUser) => {
    setBusy(true);
    try {
      setDeleting(await api<AdminUserDetail>(`/admin/users/${u.id}`));
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api(`/admin/users/${deleting.id}`, { method: "DELETE" });
      setDeleting(null);
      await load();
      notify(`已删除用户「${deleting.name}」`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const passwordOk = (value: string) => value.length >= 10 && value.length <= 200 && /[A-Za-z]/.test(value) && /\d/.test(value);
  const canCreate = !busy && createForm.name.trim().length > 0 && createForm.email.trim().length > 0 && passwordOk(createForm.password);
  const canSave = !!editing && !busy && editForm.name.trim().length > 0 && editForm.email.trim().length > 0 && (!editForm.password || passwordOk(editForm.password));

  return (
    <>
      <h1>用户</h1>
      <p className="hint">停用、改密或修改邮箱会立即撤销该用户全部会话；系统管理员和当前账号不可停用或删除。</p>
      <div className="card">
        <h3>新建用户</h3>
        <div className="form-grid">
          <label className="field"><span>姓名 *</span>
            <input className="input" maxLength={120} value={createForm.name} onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })} />
          </label>
          <label className="field"><span>邮箱 *</span>
            <input className="input" type="email" maxLength={320} autoComplete="off" value={createForm.email} onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })} />
          </label>
          <label className="field"><span>初始密码 *</span>
            <input className="input" type="password" maxLength={200} autoComplete="new-password" value={createForm.password} onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })} placeholder="至少 10 位，包含字母和数字" />
          </label>
        </div>
        <button className="btn btn-primary btn-sm" disabled={!canCreate} onClick={() => void create()}>{busy ? "处理中…" : "创建用户"}</button>
      </div>

      <h3>用户（{users.length}）</h3>
      <table className="table">
        <thead><tr><th>邮箱</th><th>姓名</th><th>类型</th><th>角色</th><th>状态</th><th>最近登录</th><th>操作</th></tr></thead>
        <tbody>
          {users.map((u) => {
            const protectedUser = u.id === selfId || u.isSystemAdmin;
            return (
              <tr key={u.id}>
                <td>{u.email}</td>
                <td>{u.name}</td>
                <td>{u.kind}</td>
                <td>{u.isSystemAdmin ? "系统管理员" : "成员"}</td>
                <td><span className={`badge ${u.status === "active" ? "badge-ok" : "badge-danger"}`}>{u.status}</span></td>
                <td>{fmtTime(u.lastLoginAt)}</td>
                <td>
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void openEdit(u)}>编辑</button>
                  {!protectedUser && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void toggle(u)}>{u.status === "active" ? "停用" : "启用"}</button>}
                  {!protectedUser && <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void openDelete(u)}>删除</button>}
                </td>
              </tr>
            );
          })}
          {!users.length && <tr><td colSpan={7} className="empty">暂无用户</td></tr>}
        </tbody>
      </table>

      {editing && (
        <div className="modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setEditing(null); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="编辑用户">
            <div className="modal-head"><h3>编辑用户</h3><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditing(null)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>姓名</span><input className="input" maxLength={120} value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></label>
              <label className="field"><span>邮箱</span><input className="input" type="email" maxLength={320} value={editForm.email} onChange={(e) => setEditForm({ ...editForm, email: e.target.value })} /></label>
              <label className="field"><span>状态</span>
                <select className="input" value={editForm.status} disabled={editing.id === selfId || editing.isSystemAdmin} onChange={(e) => setEditForm({ ...editForm, status: e.target.value as "active" | "disabled" })}>
                  <option value="active">active</option><option value="disabled">disabled</option>
                </select>
              </label>
              <label className="field"><span>重置密码（留空不变）</span><input className="input" type="password" maxLength={200} autoComplete="new-password" value={editForm.password} onChange={(e) => setEditForm({ ...editForm, password: e.target.value })} placeholder="至少 10 位，包含字母和数字" /></label>
            </div>
            <div className="hint" style={{ padding: "0 16px 12px" }}>会话 {editing.usage.sessions} · 设备 {editing.usage.deviceSessions} · 空间成员 {editing.usage.memberships}</div>
            <div className="form-actions"><button className="btn btn-primary" disabled={!canSave} onClick={() => void saveEdit()}>保存</button></div>
          </div>
        </div>
      )}

      {deleting && (
        <div className="modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setDeleting(null); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="删除用户">
            <div className="modal-head"><h3>删除用户「{deleting.name}」</h3><button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setDeleting(null)}>关闭</button></div>
            <div style={{ padding: 16 }}>
              {deleting.usage.canDelete ? (
                <p>该用户没有业务或审计引用，可以删除。会话、设备会话、空间成员和个人 ACL 将一并清除。</p>
              ) : (
                <>
                  <p>存在以下业务或审计引用，不能删除：</p>
                  <ul>{deleting.usage.blockers.map((b) => <li key={b.key}>{b.label}：{b.count}</li>)}</ul>
                </>
              )}
            </div>
            <div className="form-actions">
              <button className="btn btn-danger" disabled={busy || !deleting.usage.canDelete} onClick={() => void remove()}>确认删除</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
/** 空间管理：系统管理员可新建；空间 admin 可归档/恢复（后端无硬删除端点）。 */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/;

function SpacesView({ sys, notify }: { sys: boolean; notify: (t: string, err?: boolean) => void }) {
  const { reload } = useAuth();
  const [rows, setRows] = useState<Space[]>([]);
  const [archived, setArchived] = useState<Space[]>([]);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", slug: "", kind: "internal", description: "" });

  const load = useCallback(async () => {
    const [live, gone] = await Promise.all([
      api<Space[]>("/spaces"),
      api<Space[]>("/spaces?archived=1"),
    ]);
    setRows(live);
    setArchived(gone);
  }, []);

  useEffect(() => {
    void load().catch((e) => notify(errText(e), true));
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const slugOk = !form.slug || SLUG_RE.test(form.slug);
  const canCreate = sys && !busy && form.name.trim().length > 0 && slugOk;

  const create = async () => {
    setBusy(true);
    try {
      const body: Record<string, string> = { name: form.name.trim(), kind: form.kind };
      if (form.slug) body.slug = form.slug;
      if (form.description.trim()) body.description = form.description.trim();
      const s = await api<Space>("/spaces", { method: "POST", body });
      setForm({ name: "", slug: "", kind: "internal", description: "" });
      await load();
      await reload();
      notify(`已创建空间「${s.name}」（slug ${s.slug}）`);
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const setStatus = async (s: Space, status: "archived" | "active") => {
    setBusy(true);
    try {
      await api(`/spaces/${s.id}`, { method: "PATCH", body: { status } });
      await load();
      await reload();
      notify(
        status === "archived"
          ? `已归档「${s.name}」，可在下方「已归档」恢复`
          : `已恢复「${s.name}」`,
      );
    } catch (e) {
      notify(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const table = (list: Space[], gone: boolean) => (
    <table className="table">
      <thead>
        <tr><th>名称</th><th>slug</th><th>类型</th><th>我的角色</th><th>{gone ? "归档时间" : "创建时间"}</th><th /></tr>
      </thead>
      <tbody>
        {list.map((s) => (
          <tr key={s.id}>
            <td>{s.name}</td>
            <td><code>{s.slug}</code></td>
            <td>{s.kind === "public" ? "公开" : "内部"}</td>
            <td>{s.myRole}</td>
            <td>{fmtTime(gone ? (s.archivedAt ?? "") : s.createdAt)}</td>
            <td>
              {s.myRole === "admin" && (
                <button
                  className={`btn btn-sm ${gone ? "" : "btn-danger"}`}
                  disabled={busy}
                  onClick={() => void setStatus(s, gone ? "active" : "archived")}
                >
                  {gone ? "恢复" : "归档"}
                </button>
              )}
            </td>
          </tr>
        ))}
        {!list.length && <tr><td colSpan={6} className="empty">{gone ? "无已归档空间" : "无可见空间"}</td></tr>}
      </tbody>
    </table>
  );

  return (
    <>
      {sys && (
        <div className="card">
          <h3>新建空间</h3>
          <div className="form-grid">
            <label className="field"><span>名称 *</span>
              <input className="input" value={form.name} maxLength={120}
                onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：硬件组资料" />
            </label>
            <label className="field"><span>slug（可选）</span>
              <input className="input" value={form.slug} maxLength={80}
                onChange={(e) => setForm({ ...form, slug: e.target.value })} placeholder="小写字母/数字/连字符，3-80" />
            </label>
            <label className="field"><span>类型</span>
              <select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                <option value="internal">内部</option>
                <option value="public">公开</option>
              </select>
            </label>
            <label className="field"><span>描述</span>
              <input className="input" value={form.description} maxLength={500}
                onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </label>
          </div>
          {!slugOk && <div className="hint">slug 只允许小写字母/数字/连字符，长度 3-80；留空自动生成。</div>}
          <button className="btn btn-primary btn-sm" disabled={!canCreate} onClick={() => void create()}>
            {busy ? "处理中…" : "创建空间"}
          </button>
        </div>
      )}

      <h3>空间（{rows.length}）</h3>
      {table(rows, false)}

      <h3>已归档（{archived.length}）</h3>
      <div className="hint">归档＝本系统的"删除"：归档后不出现在空间列表与检索范围里，页面与索引仍保留，可随时恢复。</div>
      {table(archived, true)}
    </>
  );
}
