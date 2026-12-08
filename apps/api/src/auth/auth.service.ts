import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import * as argon2 from "argon2";
import { Prisma } from "@prisma/client";
import { uuidv7 } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { hashToken, newToken } from "../common/session";
import type { AuthUser } from "../common/auth-context";

const TTL_MS = env.session.ttlDays * 24 * 60 * 60 * 1000;

export interface VerifiedCredentials {
  id: string;
  email: string;
  name: string;
  isSystemAdmin: boolean;
  kind: string;
  status: string;
  passwordHash: string;
}

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  async verifyCredentials(email: string, password: string): Promise<VerifiedCredentials> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
    if (!user || user.status !== "active") {
      throw new UnauthorizedException("邮箱或密码错误");
    }
    const ok = await argon2.verify(user.passwordHash, password).catch(() => false);
    if (!ok) throw new UnauthorizedException("邮箱或密码错误");
    return user;
  }

  async lockVerifiedUser(
    tx: Prisma.TransactionClient,
    verified: VerifiedCredentials,
  ): Promise<VerifiedCredentials> {
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${verified.id}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: verified.id } });
    if (
      !user ||
      user.status !== "active" ||
      user.passwordHash !== verified.passwordHash
    ) {
      throw new UnauthorizedException("邮箱或密码错误");
    }
    return user;
  }

  /** 校验凭据并签发会话；返回原始 token（仅此次可见）与 CSRF 令牌。 */
  async login(
    email: string,
    password: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<{ user: AuthUser; token: string; csrf: string }> {
    const verified = await this.verifyCredentials(email, password);
    const token = newToken();
    const csrf = newToken();
    const user = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockVerifiedUser(tx, verified);
      await tx.session.create({
        data: {
          id: uuidv7(),
          userId: current.id,
          tokenHash: hashToken(token),
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
          expiresAt: new Date(Date.now() + TTL_MS),
        },
      });
      await tx.user.update({
        where: { id: current.id },
        data: { lastLoginAt: new Date() },
      });
      return current;
    });
    return { user: toAuthUser(user), token, csrf };
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.prisma.session
      .deleteMany({ where: { tokenHash: hashToken(token) } })
      .catch(() => undefined);
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();
    const ok = await argon2.verify(user.passwordHash, currentPassword).catch(() => false);
    if (!ok) throw new BadRequestException("原密码不正确");
    if (currentPassword === newPassword) {
      throw new BadRequestException("新密码不能与原密码相同");
    }
    const hash = await argon2.hash(newPassword, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
    await this.prisma.$transaction(async (tx) => {
      await this.lockVerifiedUser(tx, user);
      await tx.user.update({ where: { id: userId }, data: { passwordHash: hash } });
      await tx.session.deleteMany({ where: { userId } });
      await tx.deviceSession.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
      await tx.pushDevice.deleteMany({ where: { userId } });
    });
  }
}

function toAuthUser(user: VerifiedCredentials): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isSystemAdmin: user.isSystemAdmin,
    kind: user.kind,
  };
}
