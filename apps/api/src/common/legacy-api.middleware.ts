import type { NextFunction, Request, Response } from "express";
import type { KhRequest } from "./request-context";

const LEGACY_API_ROOTS = new Set([
  "auth",
  "spaces",
  "pages",
  "uploads",
  "jobs",
  "search",
  "ai",
  "admin",
  "invites",
  "health",
  "notifications",
  "approvals",
  "crawls",
  "clips",
  "graph",
  "knowledge",
]);

export function legacyApiRewrite(req: Request, _res: Response, next: NextFunction): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;
  if (pathname === "/api" || pathname.startsWith("/api/") || pathname.includes("\\")) {
    next();
    return;
  }
  if (/%2f|%5c/i.test(pathname)) {
    next();
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    next();
    return;
  }
  const segments = decoded.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    next();
    return;
  }

  const root = segments[0];
  if (!root || !LEGACY_API_ROOTS.has(root)) {
    next();
    return;
  }
  if (pathname !== `/${root}` && !pathname.startsWith(`/${root}/`)) {
    next();
    return;
  }

  (req as KhRequest).legacyApi = true;
  req.url = `/api/v1${pathname}${url.search}`;
  next();
}
