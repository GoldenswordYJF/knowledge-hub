import { Catch, ExceptionFilter, HttpException, ArgumentsHost } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import type { KhRequest } from "./request-context";

const STATUS_CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  429: "TOO_MANY_REQUESTS",
  500: "INTERNAL_ERROR",
  503: "SERVICE_UNAVAILABLE",
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<KhRequest>();
    const res = ctx.getResponse<Response>();
    const requestId = req.requestId ?? randomUUID();
    res.setHeader("X-Request-Id", requestId);

    if (res.headersSent) {
      res.end();
      return;
    }

    const normalized = normalize(exception);
    if (!(exception instanceof HttpException)) {
      console.error(`[kh-api] request=${requestId} unhandled exception`, exception);
    }
    const error = {
      code: normalized.code,
      message: normalized.message,
      details: normalized.details,
      requestId,
    };
    const body = req.legacyApi
      ? { error, code: normalized.code, message: normalized.rawMessage }
      : { error };
    res.status(normalized.status).json(body);
  }
}

function normalize(exception: unknown): {
  status: number;
  code: string;
  message: string;
  rawMessage: string | string[];
  details?: unknown;
} {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const response = exception.getResponse();
    if (typeof response === "string") {
      return { status, code: STATUS_CODES[status] ?? "HTTP_ERROR", message: response, rawMessage: response };
    }
    const value = response as Record<string, unknown>;
    const raw = value.message;
    const rawMessage = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw : exception.message;
    return {
      status,
      code: typeof value.code === "string" ? value.code : STATUS_CODES[status] ?? "HTTP_ERROR",
      message: Array.isArray(rawMessage) ? "请求参数校验失败" : rawMessage,
      rawMessage,
      details: value.details,
    };
  }

  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    if (exception.code === "P2002") {
      return { status: 409, code: "CONFLICT", message: "资源已存在", rawMessage: "资源已存在" };
    }
    if (exception.code === "P2025") {
      return { status: 404, code: "NOT_FOUND", message: "资源不存在", rawMessage: "资源不存在" };
    }
    if (exception.code === "P2003") {
      return { status: 409, code: "CONFLICT", message: "关联资源不存在", rawMessage: "关联资源不存在" };
    }
  }

  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "服务器内部错误",
    rawMessage: "服务器内部错误",
  };
}
