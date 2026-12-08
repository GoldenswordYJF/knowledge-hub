import { Body, Controller, Headers, Post, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { CurrentUser, type AuthUser } from "../common/auth-context";
import { ABSOLUTE_UPLOAD_MAX_BYTES } from "../settings/settings.constants";
import { CreateUploadDto, type UploadFile } from "./dto";
import { UploadService } from "./upload.service";

@Controller("uploads")
export class UploadsController {
  constructor(private readonly uploads: UploadService) {}

  /** M1 上传：multipart 字段 file + spaceId/parentId?/description?，响应 {pageId,objectId,jobId}。 */
  @Post()
  @UseInterceptors(
    FileInterceptor("file", {
      storage: memoryStorage(),
      // busboy 默认按 latin1 解码 filename，浏览器发的是 UTF-8 字节，中文名会变乱码。
      defParamCharset: "utf8",
      // 硬上限高于所有可配置值；业务上限由 UploadService 按当前设置校验并报 413。
      limits: { fileSize: ABSOLUTE_UPLOAD_MAX_BYTES + 1, files: 1 },
    }),
  )
  create(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: UploadFile | undefined,
    @Body() dto: CreateUploadDto,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.uploads.upload(user, file, dto, idempotencyKey);
  }
}
