import { useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { api, ApiError } from "./api";
import { useAuth } from "./auth";
import { AndroidDownload } from "./components/AndroidDownload";

export function Login() {
  const { state, setUser } = useAuth();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string } };
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (state === "ready") {
    return <Navigate to={loc.state?.from ?? "/simple"} replace />;
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api<{ user: Parameters<typeof setUser>[0] }>("/auth/login", {
        method: "POST",
        body: { email: email.trim(), password },
      });
      await setUser(r.user);
      const saved = localStorage.getItem("kh.mode");
      const target = saved === "workbench" ? "/" : saved === "admin" ? "/admin" : "/simple";
      nav(target, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-intro">
          <span className="brand-mark brand-mark-lg">KH</span>
          <h1>私有化知识库</h1>
          <p className="hint">笔记 · 文档 · 检索 · 问答，数据留在你的内网。</p>
          <ul className="login-points">
            <li>混合检索：标题、关键词与语义向量</li>
            <li>回答带引用，可回跳原文</li>
            <li>权限按空间与页面生效</li>
          </ul>
        </div>
        <form className="login-form" onSubmit={submit}>
          <h2>登录</h2>
          <label className="field">
            <span>邮箱</span>
            <input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>密码</span>
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {error && <div className="error">{error}</div>}
          <button className="btn btn-primary" disabled={busy}>
            {busy ? "登录中…" : "登录"}
          </button>
          <p className="hint">忘记密码请联系管理员。</p>
          <AndroidDownload />
        </form>
      </div>
    </div>
  );
}