import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, ApiError } from "./api";
import { TopBar } from "./components/TopBar";
import { fromLocalInput, toLocalInput, type Task } from "./Secretary";
import "./secretary.css";

type Ref = { id: string; title: string; status: string; dueAt: string | null };
type Detail = { task: Task; parent: Ref | null; children: Ref[]; dependsOn: Ref[]; blocks: Ref[] };
type Draft = { title: string; detail: string; dueAt: string | null; priority: string; question?: string | null; dependsOn: number[]; include: boolean };

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";

export function SecretaryDetail() {
  const { taskId = "" } = useParams();
  const nav = useNavigate();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [all, setAll] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [detailText, setDetailText] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [priority, setPriority] = useState("normal");
  const [pick, setPick] = useState("");
  const [pickParent, setPickParent] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const d = await api<Detail>(`/secretary/tasks/${taskId}`);
    setDetail(d);
    setTitle(d.task.title);
    setDetailText(d.task.detail);
    setDueAt(toLocalInput(d.task.dueAt));
    setPriority(d.task.priority);
    const list = await api<{ items: Task[] }>("/secretary/tasks?limit=100&tz=" + encodeURIComponent(tz()));
    setAll(list.items);
  }, [taskId]);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/secretary/tasks/${taskId}`, {
        method: "PATCH",
        body: {
          title,
          detail: detailText,
          dueAt: fromLocalInput(dueAt),
          priority,
        },
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 依赖整体替换（PUT 全量）：返回是否成功，失败时错误留在页内，不吞掉。
  const setDeps = async (ids: string[]): Promise<boolean> => {
    setError(null);
    try {
      await api(`/secretary/tasks/${taskId}/dependencies`, { method: "PUT", body: { dependsOn: ids } });
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  const complete = async (force = false) => {
    setBusy(true);
    try {
      await api(`/secretary/tasks/${taskId}`, { method: "PATCH", body: { status: "done", force } });
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "SECRETARY_DEPENDENCY_OPEN" && !force) {
        const list = (e.details as { openDependencies?: Array<{ title: string }> } | undefined)?.openDependencies ?? [];
        if (window.confirm(`存在未完成的前置任务：\n${list.map((d) => d.title).join("\n")}\n\n仍要完成吗？`)) {
          await complete(true);
        }
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelTask = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/secretary/tasks/${taskId}`, { method: "PATCH", body: { status: "cancelled" } });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const changeParent = async (parentTaskId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/secretary/tasks/${taskId}`, { method: "PATCH", body: { parentTaskId } });
      setPickParent("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeTask = async () => {
    if (!window.confirm(`删除任务「${detail?.task.title ?? ""}」？子任务会保留，但不再属于该目标。`)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/secretary/tasks/${taskId}`, { method: "DELETE" });
      nav("/secretary");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const decompose = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ tasks: Array<Omit<Draft, "include" | "dependsOn"> & { dependsOn?: number[] }> }>(
        `/secretary/tasks/${taskId}/decompose`,
        { method: "POST", body: { tz: tz() } },
      );
      setDrafts(r.tasks.map((d) => ({ ...d, detail: d.detail ?? "", dependsOn: d.dependsOn ?? [], include: true })));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const applyDecompose = async () => {
    const picked = drafts.map((d, i) => ({ d, i })).filter(({ d }) => d.include);
    if (!picked.length) return;
    const remap = new Map(picked.map(({ i }, next) => [i, next]));
    setBusy(true);
    setError(null);
    try {
      await api("/secretary/tasks/bulk", {
        method: "POST",
        body: {
          parentTaskId: taskId,
          tasks: picked.map(({ d }) => ({
            title: d.title,
            detail: d.detail,
            dueAt: d.dueAt,
            priority: d.priority,
            dependsOn: d.dependsOn.map((x) => remap.get(x)).filter((x): x is number => x !== undefined),
          })),
        },
      });
      setDrafts([]);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!detail) {
    return (
      <div className="app-shell">
        <TopBar mode="workbench" />
        <main className="secretary-page">{error ?? "加载中…"}</main>
      </div>
    );
  }

  const candidates = all.filter((t) => t.id !== taskId && !detail.dependsOn.some((d) => d.id === t.id));
  const parentCandidates = all.filter((t) => t.id !== taskId && t.id !== detail.parent?.id);

  return (
    <div className="app-shell">
      <TopBar mode="workbench" />
      <main className="secretary-page" data-testid="secretary-detail">
        <button className="btn btn-sm" onClick={() => nav("/secretary")}>返回列表</button>
        {error && <div className="secretary-error">{error}</div>}

        <section className="card">
          <input className="field-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <textarea value={detailText} rows={4} onChange={(e) => setDetailText(e.target.value)} />
          <div className="secretary-actions">
            <input type="datetime-local" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
            <select value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option value="low">低</option>
              <option value="normal">普通</option>
              <option value="high">高</option>
            </select>
            <button className="btn" disabled={busy} onClick={() => void save()}>保存</button>
            <button className="btn" disabled={busy || detail.task.status === "done"} onClick={() => void complete()}>完成</button>
            <button
              className="btn"
              disabled={busy || detail.task.status === "cancelled" || detail.task.status === "done"}
              onClick={() => void cancelTask()}
            >
              取消任务
            </button>
            <button className="btn" disabled={busy} onClick={() => void decompose()}>AI 拆解</button>
            <button className="btn" disabled={busy} onClick={() => void removeTask()}>删除</button>
          </div>
        </section>

        <section className="card" data-testid="relations">
          <h3>前置任务</h3>
          {detail.dependsOn.map((d) => (
            <div className="task-row" key={d.id}>
              <span onClick={() => nav(`/secretary/${d.id}`)}>{d.title}</span>
              <button className="btn btn-sm" onClick={() => void setDeps(detail.dependsOn.filter((x) => x.id !== d.id).map((x) => x.id))}>移除</button>
            </div>
          ))}
          <div className="secretary-actions">
            <select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">选择前置任务</option>
              {candidates.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
            </select>
            <button
              className="btn btn-sm"
              disabled={!pick}
              onClick={() => void setDeps([...detail.dependsOn.map((d) => d.id), pick]).then((ok) => { if (ok) setPick(""); })}
            >
              添加前置
            </button>
          </div>

          <h3>后置任务</h3>
          {detail.blocks.length === 0 && <p className="muted">暂无</p>}
          {detail.blocks.map((d) => <div className="task-row" key={d.id} onClick={() => nav(`/secretary/${d.id}`)}>{d.title}</div>)}

          <h3>子任务 {detail.children.length > 0 && `(${detail.children.filter((c) => c.status === "done").length}/${detail.children.length})`}</h3>
          {detail.children.length === 0 && <p className="muted">暂无</p>}
          {detail.children.map((c) => <div className="task-row" key={c.id} onClick={() => nav(`/secretary/${c.id}`)}>{c.title} · {c.status}</div>)}

          <h3>所属目标</h3>
          {detail.parent
            ? (
              <div className="task-row">
                <span onClick={() => nav(`/secretary/${detail.parent!.id}`)}>{detail.parent.title}</span>
                <button className="btn btn-sm" onClick={() => void changeParent(null)}>解除</button>
              </div>
            )
            : <p className="muted">无</p>}
          <div className="secretary-actions">
            <select value={pickParent} onChange={(e) => setPickParent(e.target.value)}>
              <option value="">选择所属目标</option>
              {parentCandidates.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
            </select>
            <button className="btn btn-sm" disabled={busy || !pickParent} onClick={() => void changeParent(pickParent)}>设为所属目标</button>
          </div>
        </section>

        {drafts.length > 0 && (
          <section className="card" data-testid="decompose-drafts">
            <h3>拆解草稿</h3>
            {drafts.map((draft, i) => (
              <div className="draft-card" key={i}>
                <input type="checkbox" checked={draft.include} onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, include: e.target.checked } : d)))} />
                <input className="draft-title" value={draft.title} onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, title: e.target.value } : d)))} />
                <input
                  type="datetime-local"
                  value={toLocalInput(draft.dueAt)}
                  onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, dueAt: fromLocalInput(e.target.value) } : d)))}
                />
                <select
                  value={draft.priority}
                  onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, priority: e.target.value } : d)))}
                >
                  <option value="low">低</option>
                  <option value="normal">普通</option>
                  <option value="high">高</option>
                </select>
                <span className="muted">前置：</span>
                {drafts.map((other, j) => j === i ? null : (
                  <label key={j} className="deps-box">
                    <input
                      type="checkbox"
                      checked={draft.dependsOn.includes(j)}
                      onChange={(e) =>
                        setDrafts((prev) =>
                          prev.map((d, k) =>
                            k === i
                              ? { ...d, dependsOn: e.target.checked ? [...d.dependsOn, j] : d.dependsOn.filter((x) => x !== j) }
                              : d,
                          ),
                        )
                      }
                    />
                    {other.title.slice(0, 12)}
                  </label>
                ))}
              </div>
            ))}
            <button className="btn" disabled={busy} onClick={() => void applyDecompose()}>加入子任务</button>
          </section>
        )}
      </main>
    </div>
  );
}
