import { ForbiddenException, HttpException, Injectable, NotFoundException } from "@nestjs/common";
import crypto from "node:crypto";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { hkdfSha256 } from "../common/hkdf";
import { SettingsService } from "../settings/settings.service";
import type { AuthUser } from "../common/auth-context";
import type { RegisterPushDeviceDto } from "./dto";

// token 明文既不落库也不落日志：哈希作幂等键、密文供将来发送链路取用，两者各用独立 HKDF 域。
const HASH_KEY = hkdfSha256(env.session.secret, "kh-push-token-v1");
const ENC_KEY = hkdfSha256(env.session.secret, "kh-push-token-enc-v1");

function encryptToken(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ct.toString("base64")}`;
}

@Injectable()
export class PushService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async register(user: AuthUser, dto: RegisterPushDeviceDto) {
    const { push } = await this.settings.get();
    if (!push.enabled) {
      throw new HttpException({ code: "PUSH_UNAVAILABLE", message: "推送通道未启用，请继续轮询通知" }, 503);
    }
    const tokenHash = crypto.createHmac("sha256", HASH_KEY).update(dto.token).digest("hex");
    const tokenEncrypted = encryptToken(dto.token);
    const deviceSessionId = user.deviceId ?? null;
    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      // 同设备换 token（FCM 轮换）：先撤旧哈希行，腾出 (user_id, device_id) 唯一键。
      await tx.pushDevice.deleteMany({
        where: { userId: user.id, deviceId: dto.deviceId, tokenHash: { not: tokenHash } },
      });
      // 幂等按 token_hash：密文每次随机 IV 不同，不能按密文判等。
      return tx.pushDevice.upsert({
        where: { userId_tokenHash: { userId: user.id, tokenHash } },
        update: { deviceId: dto.deviceId, platform: dto.platform, deviceSessionId, tokenEncrypted, lastSeenAt: now },
        create: {
          id: uuidv7(),
          userId: user.id,
          deviceId: dto.deviceId,
          deviceSessionId,
          platform: dto.platform,
          tokenHash,
          tokenEncrypted,
          lastSeenAt: now,
        },
      });
    });
    return { deviceId: row.deviceId, platform: row.platform, createdAt: row.createdAt, lastSeenAt: row.lastSeenAt };
  }

  async unregister(user: AuthUser, deviceId: string): Promise<void> {
    const deleted = await this.prisma.pushDevice.deleteMany({ where: { userId: user.id, deviceId } });
    if (deleted.count) return;
    const other = await this.prisma.pushDevice.findFirst({ where: { deviceId }, select: { id: true } });
    if (other) throw new ForbiddenException({ code: "FORBIDDEN", message: "该设备属于其他用户" });
    throw new NotFoundException("推送设备不存在");
  }
}