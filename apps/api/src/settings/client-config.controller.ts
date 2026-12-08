import { Controller, Get, Inject } from "@nestjs/common";
import { Public } from "../common/auth-context";
import { env } from "../config/env";
import { PrismaService } from "../prisma/prisma.service";
import { STORAGE, type StoragePort } from "../storage/storage.port";
import { SETTING_DEFAULTS, SETTING_KEYS } from "./settings.constants";
import { SettingsService } from "./settings.service";

// 移动客户端公开配置（契约 04 §5.1，M2-A A.1）：仅非敏感字段，无密钥。
// capabilities 随切片落地逐个翻 true，防 APP 提前依赖未实现能力。

@Controller("client")
export class ClientConfigController {
  constructor(
    private readonly settings: SettingsService,
    private readonly prisma: PrismaService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  @Public()
  @Get("config")
  async config() {
    const { maxBytes } = await this.settings.uploadLimit();
    const { push } = await this.settings.get();
    const row = await this.prisma.systemSetting.findUnique({
      where: { key: SETTING_KEYS.appMinVersion },
      select: { value: true },
    });
    const minAppVersion =
      typeof row?.value === "string" && row.value.trim() ? row.value : SETTING_DEFAULTS.appMinVersion;
    return {
      apiVersion: "v1",
      minAppVersion,
      // maxBytes=分片直传总上限、singleLimit=单文件中转上限：同源 settings.uploadLimit()，语义分别定义。
      upload: { maxBytes, singleLimit: maxBytes, partSize: env.upload.partSize, sessionHours: env.upload.sessionHours },
      capabilities: {
        // A.6：随 push.enabled 设置开关（缺省 false，APP 降级轮询）。
        push: push.enabled,
        // A.5：/sync/bootstrap + /sync/changes 已落地。
        offlineCache: true,
        // A.4：预签名直传能力以存储驱动为准（fs=false 走 M1 中转，minio=true）。
        resumableUpload: this.storage.resumable,
        rangeDownload: true,
        sseResume: true,
        ocr: env.parser.ocr,
        asr: env.parser.asr,
      },
      deepLinkHost: env.client.deepLinkHost,
    };
  }
}