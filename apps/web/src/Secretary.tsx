import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "./api";
import { TopBar } from "./components/TopBar";
import "./secretary.css";

export type Task = {
  id: string;
  title: string;
  detail: string;
  status: string;
  priority: string;
  dueAt: string | null;
  parentTaskId: string | null;
  source: string;
  openDeps?: number;
  childTotal?: number;
  childDone?: number;
};

type Draft = {
  title: string;
  detail: string;
  dueAt: string | null;
  priority: string;
  question?: string | null;
  dependsOn?: number[];
  include: boolean;
};

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
const DAY = 86_400_000;

export function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function fromLocalInput(value: string): string | null {
  return value ? new Date(value).toISOString() : null;
}

export function groupTasks(tasks: Task[], now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(start.getTime() + DAY);
  const dow = (start.getDay() + 6) % 7;
  const nextMonday = new Date(start.getTime() + (7 - dow) * DAY);
  const groups: Array<{ key: string; label: string; items: Task[] }> = [
    { key: "overdue", label: "逾期", items: [] },
    { key: "today", label: "今天", items: [] },
    { key: "week", label: "本周", items: [] },
    { key: "later", label: "以后", items: [] },
    { key: "nodate", label: "无日期", items: [] },
    { key: "done", label: "已完成", items: [] },
  ];
  for (const task of tasks) {
    const group = task.status === "done" || task.status === "cancelled"
      ? groups[5]!
      : !task.dueAt
        ? groups[4]!
        : new Date(task.dueAt) < start
          ? groups[0]!
          : new Date(task.dueAt) < tomorrow
            ? groups[1]!
            : new Date(task.dueAt) < nextMonday
              ? groups[2]!
              : groups[3]!;
    group.items.push(task);
  }
  for (const g of groups) {
    g.items.sort((a, b) => (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999"));
  }
  return groups.filter((g) => g.items.length > 0);
}

function manualDrafts(text: string): Draft[] {
  return text.split(/\n+/).map((line) => line.trim()).filter(Boolean).map((title) => ({
    title: title.slice(0, 120),
    detail: "",
    dueAt: null,
    priority: "normal",
    include: true,
  }));
}

export function Secretary() {
  const nav = useNavigate();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 已完成默认折叠（spec §7.2）。
  const [showDone, setShowDone] = useState(false);

  const load = useCallback(async (cursor?: string) => {
    const query = new URLSearchParams({ limit: "100", tz: tz() });
    if (cursor) query.set("cursor", cursor);
    const r = await api<{ items: Task[]; nextCursor: string | null }>("/secretary/tasks?" + query.toString());
    setTasks((prev) => (cursor ? [...prev, ...r.items] : r.items));
    setNextCursor(r.nextCursor);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  const extract = async () => {
    if (!input.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ tasks: Array<Omit<Draft, "include">> }>("/secretary/tasks/extract", {
        method: "POST",
        body: { text: input, tz: tz() },
      });
      // 不再本地过滤空标题：服务端 normalizeAiTasks 已丢弃空标题并重排下标，
      // 客户端再过滤会让 dependsOn 指向错位的草稿（下标漂移）。
      if (!r.tasks.length) throw new Error("没有整理出可执行任务");
      setDrafts(r.tasks.map((d) => ({ ...d, detail: d.detail ?? "", include: true })));
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.message}，可手动整理` : e instanceof Error ? e.message : String(e);
      setError(msg);
      setDrafts(manualDrafts(input));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    const picked = drafts.map((d, i) => ({ d, i })).filter(({ d }) => d.include && d.title.trim());
    if (!picked.length || busy) return;
    const remap = new Map(picked.map(({ i }, next) => [i, next]));
    setBusy(true);
    setError(null);
    try {
      await api("/secretary/tasks/bulk", {
        method: "POST",
        body: {
          tasks: picked.map(({ d }) => ({
            title: d.title,
            detail: d.detail,
            dueAt: d.dueAt,
            priority: d.priority,
            dependsOn: (d.dependsOn ?? [])
              .map((x) => remap.get(x))
              .filter((x): x is number => x !== undefined),
          })),
          sourceText: input || null,
        },
      });
      setDrafts([]);
      setInput("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const setStatus = async (task: Task, status: string, force = false) => {
    try {
      await api(`/secretary/tasks/${task.id}`, { method: "PATCH", body: { status, force } });
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "SECRETARY_DEPENDENCY_OPEN" && !force) {
        const list = (e.details as { openDependencies?: Array<{ title: string }> } | undefined)?.openDependencies ?? [];
        const ok = window.confirm(`存在未完成的前置任务：\n${list.map((d) => d.title).join("\n")}\n\n仍要完成吗？`);
        if (ok) await setStatus(task, status, true);
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async (task: Task) => {
    if (!window.confirm(`删除任务「${task.title}」？`)) return;
    setError(null);
    try {
      await api(`/secretary/tasks/${task.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const loadMore = async () => {
    if (!nextCursor || busy) return;
    setBusy(true);
    setError(null);
    try {
      await load(nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 移除单张草稿，并同步修正其余草稿 dependsOn 的下标（> index 前移一位，指向自己则丢弃）。
  const removeDraft = (index: number) => {
    setDrafts((prev) =>
      prev
        .filter((_, j) => j !== index)
        .map((d) =>
          d.dependsOn && d.dependsOn.length > 0
            ? {
                ...d,
                dependsOn: d.dependsOn.filter((x) => x !== index).map((x) => (x > index ? x - 1 : x)),
              }
            : d,
        ),
    );
  };

  const groups = useMemo(() => groupTasks(tasks), [tasks]);

  return (
    <div className="app-shell">
      <TopBar mode="workbench" />
      <main className="secretary-page" data-testid="secretary-page">
        <section className="secretary-inbox">
          <h2>告诉小秘书</h2>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void extract();
            }}
            placeholder="例如：周五前把季度报告发给老王，下周三交报销"
            rows={4}
          />
          <div className="secretary-actions">
            <button className="btn" disabled={busy || !input.trim()} onClick={() => void extract()}>
              {busy ? "整理中…" : "整理"}
            </button>
            {error && <span className="secretary-error">{error}</span>}
          </div>
        </section>

        {drafts.length > 0 && (
          <section className="secretary-drafts" data-testid="drafts">
            <h3>待确认</h3>
            {drafts.map((draft, i) => (
              <div className={`draft-card${draft.question ? " has-question" : ""}`} key={i}>
                <div className="draft-card-head">
                  <label className="draft-include">
                    <input
                      type="checkbox"
                      checked={draft.include}
                      onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, include: e.target.checked } : d)))}
                    />
                    <span>加入</span>
                  </label>
                  <button className="btn btn-sm draft-remove" type="button" onClick={() => removeDraft(i)}>
                    移除
                  </button>
                </div>
                <input
                  className="draft-title"
                  value={draft.title}
                  onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, title: e.target.value } : d)))}
                />
                <input
                  className="draft-detail"
                  value={draft.detail}
                  placeholder="备注（可选）"
                  onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, detail: e.target.value } : d)))}
                />
                <input
                  type="datetime-local"
                  value={toLocalInput(draft.dueAt)}
                  onChange={(e) =>
                    setDrafts((prev) =>
                      prev.map((d, j) => (j === i ? { ...d, dueAt: fromLocalInput(e.target.value) } : d)),
                    )
                  }
                />
                <select
                  value={draft.priority}
                  onChange={(e) => setDrafts((prev) => prev.map((d, j) => (j === i ? { ...d, priority: e.target.value } : d)))}
                >
                  <option value="low">低</option>
                  <option value="normal">普通</option>
                  <option value="high">高</option>
                </select>
                {draft.question && <span className="draft-question">{draft.question}</span>}
              </div>
            ))}
            <button className="btn" disabled={busy} onClick={() => void confirm()}>
              全部加入任务
            </button>
          </section>
        )}

        <section className="secretary-board" data-testid="secretary-board">
          {groups.map((group) => {
            const collapsible = group.key === "done";
            const collapsed = collapsible && !showDone;
            return (
              <div className="task-group" key={group.key} data-group={group.key} data-collapsed={collapsed ? "true" : "false"}>
                {collapsible ? (
                  <button
                    className="task-group-toggle"
                    type="button"
                    aria-expanded={showDone}
                    onClick={() => setShowDone((v) => !v)}
                  >
                    {group.label}（{showDone ? "展开" : "折叠"}） <span className="count">{group.items.length}</span>
                  </button>
                ) : (
                  <h3>
                    {group.label} <span className="count">{group.items.length}</span>
                  </h3>
                )}
                {!collapsed &&
                  group.items.map((task) => (
                    <div className="task-row" key={task.id} data-task-id={task.id} onClick={() => nav(`/secretary/${task.id}`)}>
                      <span className={`prio prio-${task.priority}`} />
                      <span className={`task-title ${task.status === "done" ? "done" : ""}`}>{task.title}</span>
                      {(task.openDeps ?? 0) > 0 && <span className="task-meta">前置 {task.openDeps}</span>}
                      {(task.childTotal ?? 0) > 0 && (
                        <span className="task-meta">子任务 {task.childDone}/{task.childTotal}</span>
                      )}
                      <span className="task-due">{task.dueAt ? new Date(task.dueAt).toLocaleString() : "无日期"}</span>
                      <button
                        className="btn btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          void setStatus(task, task.status === "done" ? "planned" : "done");
                        }}
                      >
                        {task.status === "done" ? "恢复" : "完成"}
                      </button>
                      {task.status !== "done" && task.status !== "cancelled" && (
                        <button
                          className="btn btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            void setStatus(task, "cancelled");
                          }}
                        >
                          取消
                        </button>
                      )}
                      <button
                        className="btn btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          nav(`/secretary/${task.id}`);
                        }}
                      >
                        编辑
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          void remove(task);
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))}
              </div>
            );
          })}
          {nextCursor && (
            <button className="btn" disabled={busy} onClick={() => void loadMore()}>
              加载更多
            </button>
          )}
        </section>
      </main>
    </div>
  );
}
