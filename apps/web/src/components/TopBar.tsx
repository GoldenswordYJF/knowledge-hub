import { NavLink, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import { ThemeToggle } from "./ThemeToggle";
import { NotificationBell } from "./NotificationBell";
import { ChatIcon, DeskIcon, GraphIcon, SparkIcon, WrenchIcon } from "./Icons";

export type Mode = "simple" | "workbench" | "admin";

const MODES: Array<{ to: string; mode: Mode; label: string; end?: boolean; Icon: typeof ChatIcon }> = [
  { to: "/simple", mode: "simple", label: "简洁", Icon: ChatIcon },
  { to: "/", mode: "workbench", label: "工作台", end: true, Icon: DeskIcon },
  { to: "/admin", mode: "admin", label: "维护", Icon: WrenchIcon },
];

export function TopBar({ mode, right }: { mode: Mode; right?: React.ReactNode }) {
  const { me, logout } = useAuth();
  const nav = useNavigate();

  const switchMode = (next: Mode) => {
    localStorage.setItem("kh.mode", next);
  };

  const links = MODES.filter((m) => m.mode !== "admin" || me?.canMaintain);

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <span className="brand-mark">KH</span>
        <strong>Knowledge Hub</strong>
      </div>
      <nav className="topbar-nav" aria-label="界面模式">
        {links.map(({ to, mode: m, label, end, Icon }) => (
          <NavLink
            key={to}
            className={({ isActive }) => (isActive ? "navlink icon-btn active" : "navlink icon-btn")}
            to={to}
            end={end}
            title={`${label}模式${m === mode ? "（当前）" : ""}`}
            aria-label={`${label}模式`}
            aria-current={m === mode ? "page" : undefined}
            onClick={() => switchMode(m)}
          >
            <Icon size={17} />
          </NavLink>
        ))}
      </nav>
      <NavLink
        className={({ isActive }) => (isActive ? "navlink icon-btn active" : "navlink icon-btn")}
        to="/secretary"
        title="小秘书"
        aria-label="小秘书"
      >
        <SparkIcon size={17} />
      </NavLink>
      <NavLink
        className={({ isActive }) => (isActive ? "navlink icon-btn active" : "navlink icon-btn")}
        to="/knowledge-graph"
        title="知识点图谱"
        aria-label="知识点图谱"
      >
        <GraphIcon size={17} />
      </NavLink>
      <div className="spacer" />
      {right}
      <NotificationBell />
      <ThemeToggle />
      <div className="user-chip" title={me?.user.email}>
        {me?.user.name ?? me?.user.email}
        {me?.user.isSystemAdmin && <span className="badge badge-soft">系统管理员</span>}
      </div>
      <button
        className="btn btn-ghost btn-sm"
        onClick={async () => {
          await logout();
          nav("/login", { replace: true });
        }}
      >
        退出
      </button>
    </header>
  );
}
