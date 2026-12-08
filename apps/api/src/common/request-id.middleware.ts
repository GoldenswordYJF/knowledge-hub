import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { KhRequest } from "./request-context";

export function requestId(req: Request, res: Response, next: NextFunction): void {
  const id = randomUUID();
  (req as KhRequest).requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
}
