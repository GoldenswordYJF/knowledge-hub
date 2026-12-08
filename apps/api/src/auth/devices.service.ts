import { HttpException, Injectable, NotFoundException } from "@nestjs/common";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { hashToken, newToken } from "../common/session";
import type { AuthUser } from "../common/auth-context";
import { AuthService } from "./auth.service";
import type { DeviceLoginDto, DeviceRefreshDto } from "./devices.dto";

const ACCESS_TTL_MS = env.device.accessTtlSeconds * 1000;
const REFRESH_TTL_MS = env.device.refreshTtlSeconds * 1000;

@Injectable()
export class DeviceAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async login(
    dto: DeviceLoginDto,
    meta: { ip?: string; userAgent?: string },
  ) {
    const verified = await this.auth.verifyCredentials(dto.email, dto.password);
    const deviceId = uuidv7();
    const familyId = uuidv7();
    const accessToken = newToken();
    const refreshToken = newToken();
    const now = Date.now();
    const accessExpiresAt = new Date(now + ACCESS_TTL_MS);
    const refreshExpiresAt = new Date(now + REFRESH_TTL_MS);
    const user = await this.prisma.$transaction(async (tx) => {
      const current = await this.auth.lockVerifiedUser(tx, verified);
      await tx.deviceSession.create({
        data: {
          id: deviceId,
          userId: current.id,
          familyId,
          deviceName: dto.deviceName ?? null,
          platform: dto.platform,
          accessTokenHash: hashToken(accessToken),
          accessExpiresAt,
          refreshExpiresAt,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        },
      });
      await tx.deviceRefreshToken.create({
        data: {
          id: uuidv7(),
          sessionId: deviceId,
          tokenHash: hashToken(refreshToken),
          expiresAt: refreshExpiresAt,
        },
      });
      await tx.user.update({ where: { id: current.id }, data: { lastLoginAt: new Date() } });
      return current;
    });
    return {
      accessToken,
      refreshToken,
      tokenType: "Bearer",
      accessExpiresIn: env.device.accessTtlSeconds,
      refreshExpiresAt,
      deviceId,
      user: toAuthUser(user),
    };
  }

  async refresh(dto: DeviceRefreshDto) {
    const tokenHash = hashToken(dto.refreshToken.toLowerCase());
    const found = await this.prisma.deviceRefreshToken.findUnique({
      where: { tokenHash },
      select: { id: true, sessionId: true },
    });
    if (!found) throw refreshInvalid();

    const result = await this.prisma.$transaction(async (tx) => {
      const session = await tx.deviceSession.update({
        where: { id: found.sessionId },
        data: { lastSeenAt: new Date() },
        select: { id: true, userId: true, revokedAt: true, refreshExpiresAt: true },
      });
      const user = await tx.user.findUnique({ where: { id: session.userId } });
      if (
        session.revokedAt ||
        session.refreshExpiresAt.getTime() <= Date.now() ||
        !user ||
        user.status !== "active"
      ) {
        await tx.deviceSession.update({
          where: { id: session.id },
          data: { revokedAt: session.revokedAt ?? new Date() },
        });
        return { ok: false as const };
      }

      const consumed = await tx.deviceRefreshToken.updateMany({
        where: { id: found.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (consumed.count !== 1) {
        await tx.deviceSession.update({
          where: { id: session.id },
          data: { revokedAt: new Date() },
        });
        return { ok: false as const };
      }

      const accessToken = newToken();
      const refreshToken = newToken();
      const accessExpiresAt = new Date(Date.now() + ACCESS_TTL_MS);
      await tx.deviceRefreshToken.create({
        data: {
          id: uuidv7(),
          sessionId: session.id,
          tokenHash: hashToken(refreshToken),
          expiresAt: session.refreshExpiresAt,
        },
      });
      await tx.deviceSession.update({
        where: { id: session.id },
        data: { accessTokenHash: hashToken(accessToken), accessExpiresAt },
      });
      return {
        ok: true as const,
        accessToken,
        refreshToken,
        accessExpiresAt,
        refreshExpiresAt: session.refreshExpiresAt,
        deviceId: session.id,
        user: toAuthUser(user),
      };
    });

    if (!result.ok) throw refreshInvalid();
    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      tokenType: "Bearer",
      accessExpiresIn: env.device.accessTtlSeconds,
      accessExpiresAt: result.accessExpiresAt,
      refreshExpiresAt: result.refreshExpiresAt,
      deviceId: result.deviceId,
      user: result.user,
    };
  }

  async logout(dto: DeviceRefreshDto): Promise<void> {
    const found = await this.prisma.deviceRefreshToken.findUnique({
      where: { tokenHash: hashToken(dto.refreshToken.toLowerCase()) },
      select: { sessionId: true },
    });
    if (!found) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.deviceSession.update({
        where: { id: found.sessionId },
        data: { revokedAt: new Date() },
      });
      await tx.pushDevice.deleteMany({ where: { deviceSessionId: found.sessionId } });
    });
  }

  list(user: AuthUser) {
    return this.prisma.deviceSession.findMany({
      where: { userId: user.id, revokedAt: null, refreshExpiresAt: { gt: new Date() } },
      select: {
        id: true,
        deviceName: true,
        platform: true,
        lastSeenAt: true,
        createdAt: true,
        accessExpiresAt: true,
        refreshExpiresAt: true,
      },
      orderBy: { lastSeenAt: "desc" },
    }).then((devices) => devices.map((device) => ({ ...device, current: device.id === user.deviceId })));
  }

  async revoke(userId: string, deviceId: string): Promise<void> {
    const result = await this.prisma.$transaction(async (tx) => {
      const revoked = await tx.deviceSession.updateMany({
        where: { id: deviceId, userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (revoked.count) await tx.pushDevice.deleteMany({ where: { userId, deviceSessionId: deviceId } });
      return revoked;
    });
    if (result.count === 0) throw new NotFoundException("设备不存在");
  }

  async revokeAll(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.deviceSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.pushDevice.deleteMany({ where: { userId } });
    });
  }
}

function refreshInvalid(): HttpException {
  return new HttpException({ code: "REFRESH_INVALID", message: "refresh token 无效或已过期" }, 401);
}

function toAuthUser(user: {
  id: string;
  email: string;
  name: string;
  isSystemAdmin: boolean;
  kind: string;
}): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isSystemAdmin: user.isSystemAdmin,
    kind: user.kind,
  };
}
