import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnsupportedMediaTypeException } from "@nestjs/common";
import type { Request } from "express";
import { CSRF_COOKIE, SESSION_COOKIE } from "../session";

@Injectable()
export class DeviceRequestGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!/^application\/json(?:\s*;|$)/i.test(req.header("content-type") ?? "")) {
      throw new UnsupportedMediaTypeException("设备端点仅接受 application/json");
    }
    if (req.cookies?.[SESSION_COOKIE] !== undefined || req.cookies?.[CSRF_COOKIE] !== undefined) {
      throw new ForbiddenException("设备端点不接受 Web Cookie");
    }
    return true;
  }
}
