import type { Request } from "express";
import type { AuthUser } from "./auth-context";

export type AuthKind = "cookie" | "bearer";

export interface RequestContext {
  requestId?: string;
  authKind?: AuthKind;
  legacyApi?: boolean;
}

export type KhRequest = Request & RequestContext & { user?: AuthUser | null };
