import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { api, type Me, type User } from "./api";

type AuthState = "loading" | "ready" | "anon";

type AuthValue = {
  state: AuthState;
  me: Me | null;
  reload: () => Promise<void>;
  setUser: (user: User) => Promise<void>;
  logout: () => Promise<void>;
};

const AuthCtx = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>("loading");
  const [me, setMe] = useState<Me | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await api<Me>("/auth/me");
      setMe(next);
      setState("ready");
    } catch {
      setMe(null);
      setState("anon");
    }
  }, []);

  const setUser = useCallback(
    async (_user: User) => {
      await reload();
    },
    [reload],
  );

  const logout = useCallback(async () => {
    try {
      await api<void>("/auth/logout", { method: "POST" });
    } finally {
      setMe(null);
      setState("anon");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return <AuthCtx.Provider value={{ state, me, reload, setUser, logout }}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthValue {
  const v = useContext(AuthCtx);
  if (!v) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return v;
}

export function RequireAuth() {
  const { state } = useAuth();
  const loc = useLocation();
  if (state === "loading") {
    return <div className="boot">正在载入…</div>;
  }
  if (state === "anon") {
    return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  }
  return <Outlet />;
}

export function RequireMaintain() {
  const { me } = useAuth();
  if (!me?.canMaintain) {
    return (
      <div className="boot">
        无权进入维护模式。
        <a href="/">返回工作台</a>
      </div>
    );
  }
  return <Outlet />;
}