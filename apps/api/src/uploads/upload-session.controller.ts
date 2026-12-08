import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from "@nestjs/common";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { RateLimitGuard } from "../common/guards/rate-limit.guard";
import { CompleteUploadDto, InitUploadDto } from "./dto";
import { UploadSessionService } from "./upload-session.service";

/** 上传限流（A.4，挂 A.1 通用守卫）：init/sign/complete 20/分/用户，best-effort（Redis 故障放行）。 */
const UploadRateLimit = RateLimitGuard({ name: "upload", max: 20, windowSeconds: 60, keyBy: "user" });

/**
 * M2-A A.4 预签名分片直传/续传端点（契约 04 §5.5:121-126）。
 * M1 POST /uploads 中转路在 UploadsController，保留不动；本控制器只承载 M2 直传会话。
 */
@Controller("uploads")
export class UploadSessionController {
  constructor(private readonly sessions: UploadSessionService) {}

  @Post("init")
  @UseGuards(UploadRateLimit)
  init(
    @CurrentUser() user: AuthUser,
    @Body() dto: InitUploadDto,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.sessions.init(user, dto, idempotencyKey);
  }

  @Post(":uploadId/parts/:partNumber/sign")
  @HttpCode(200)
  @UseGuards(UploadRateLimit)
  sign(
    @CurrentUser() user: AuthUser,
    @Param("uploadId", ParseUUIDPipe) uploadId: string,
    @Param("partNumber", ParseIntPipe) partNumber: number,
  ) {
    return this.sessions.sign(user, uploadId, partNumber);
  }

  @Get(":uploadId")
  get(@CurrentUser() user: AuthUser, @Param("uploadId", ParseUUIDPipe) uploadId: string) {
    return this.sessions.get(user, uploadId);
  }

  @Post(":uploadId/complete")
  @HttpCode(200)
  @UseGuards(UploadRateLimit)
  complete(
    @CurrentUser() user: AuthUser,
    @Param("uploadId", ParseUUIDPipe) uploadId: string,
    @Body() dto: CompleteUploadDto,
  ) {
    return this.sessions.complete(user, uploadId, dto);
  }

  @Delete(":uploadId")
  @HttpCode(204)
  abort(@CurrentUser() user: AuthUser, @Param("uploadId", ParseUUIDPipe) uploadId: string) {
    return this.sessions.abort(user, uploadId);
  }
}