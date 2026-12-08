import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, fmtTime } from "../api";
import { BellIcon } from "./Icons";

type Note = {
  id: string;
  type: string;
  payload: { summary?: string; [k: string]: unknown };
  readAt: string | null;
  createdAt: string;
};

const TYPE_LABEL: Record<string, string> = {
  "approval.requested": "审批请求",
  "approval.approved": "审批通过",
  "approval.rejected": "审批驳回",
  "approval.cancelled": "审批撤销",
  "approval.revoked": "审批收回",
  "approval.expired": "审批过期",
  "job.failed": "任务失败",
  "health.warn": "健康告警",
};

function target(type: string): string {
  if (type.startsWith("approval.")) return "/admin?tab=approvals";
  if (type === "job.failed") return "/admin?tab=jobs";
  if (type === "health.warn") return "/admin?tab=health";
  return "/";
}

/** 全模式可见的通知铃铛：未读数 + 最近列表 + 已读；不放在仅管理员可访问的路由下。 */
export function NotificationBell() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Note[]>([]);
  const [unread, setUnread] = useState(0);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Note[]; unread: number }>("/notifications?limit=20");
      setItems(r.items);
      setUnread(r.unread);
    } catch {
      /* 未登录/网络异常时保持安静，不打断主流程 */
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const openNote = async (n: Note) => {
    setOpen(false);
    if (!n.readAt) {
      try {
        await api(`/notifications/${n.id}/read`, { method: "POST" });
      } catch {
        /* 已读失败的提示不值得打断跳转 */
      }
      void load();
    }
    nav(target(n.type));
  };

  const markAll = async () => {
    const raw = items.filter((n) => !n.readAt);
    if (!raw.length) return;
    setBusy(true);
    try {
      await Promise.all(raw.map((n) => api(`/notifications/${n.id}/read`, { method: "POST" })));
      void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="notif-wrap" ref={wrapRef}>
      <button
        className="icon-btn notif-btn"
        aria-label={unread > 0 ? `通知，${unread} 条未读` : "通知"}
        title="通知"
        onClick={() => {
          setOpen((v) => !v);
          if (!open) void load();
        }}
      >
        <BellIcon size={17} />
        {unread > 0 && <span className="notif-dot">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="通知列表">
          <div className="notif-head">
            <strong>通知</strong>
            <button className="btn btn-ghost btn-sm" onClick={() => void markAll()} disabled={busy || unread === 0}>
              全部已读
            </button>
          </div>
          <div className="notif-list">
            {items.length === 0 && <div className="empty">暂无通知</div>}
            {items.map((n) => (
              <button
                key={n.id}
                className={`notif-item ${n.readAt ? "" : "unread"}`}
                onClick={() => void openNote(n)}
                title={n.payload.summary ?? ""}
              >
                <span className="notif-type">{TYPE_LABEL[n.type] ?? n.type}</span>
                <span className="notif-text">{n.payload.summary ?? n.type}</span>
                <span className="notif-time">{fmtTime(n.createdAt)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}