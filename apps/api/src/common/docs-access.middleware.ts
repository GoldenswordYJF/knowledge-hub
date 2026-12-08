import type { NextFunction, Response } from "express";
import { SESSION_COOKIE, hashToken } from "./session";
import type { PrismaService } from "../prisma/prisma.service";
import type { KhRequest } from "./request-context";

const DOCS_PATHS = ["/api/docs", "/api/docs-json", "/api/openapi.json"];

export function docsAccess(prisma: PrismaService, enabled: boolean) {
  return async (req: KhRequest, res: Response, next: NextFunction): Promise<void> => {
    const isDocs = DOCS_PATHS.some(
      (path) => req.path === path || (path === "/api/docs" && req.path.startsWith(`${path}/`)),
    );
    if (!isDocs) {
      next();
      return;
    }
    if (!enabled) {
      res.status(404).end();
      return;
    }

    try {
      const token = req.cookies?.[SESSION_COOKIE];
      const session = token
        ? await prisma.session.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } })
        : null;
      if (
        !session ||
        session.expiresAt.getTime() <= Date.now() ||
        session.user.status !== "active" ||
        !session.user.isSystemAdmin
      ) {
        res.status(401).json({
          error: { code: "UNAUTHORIZED", message: "需要系统管理员登录", requestId: req.requestId },
        });
        return;
      }
      next();
    } catch {
      res.status(503).json({
        error: { code: "SERVICE_UNAVAILABLE", message: "文档服务暂不可用", requestId: req.requestId },
      });
    }
  };
}
