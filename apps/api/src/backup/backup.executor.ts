import { Injectable, Inject, Logger } from "@nestjs/common";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { BackupJobData } from "@kh/shared";
import { PrismaService } from "../prisma/prisma.service";
import { env } from "../config/env";
import { ObjectMissingError, STORAGE, type StoragePort } from "../storage/storage.port";

interface FileStats {
  files: number;
  bytes: number;
}

/** 镜像结果：skipped 为登记在册但字节缺失的对象数（上传与登记非同事务）。 */
interface MirrorStats extends FileStats {
  skipped: number;
}

/**
 * 备份作业（设计 F-10 / 5.12）：pg_dump 自定义格式 + 对象存储镜像 + manifest，
 * 状态机 running → success|failed；恢复是离线脚本，不在此自动执行。
 */
@Injectable()
export class BackupExecutor {
  private readonly log = new Logger(BackupExecutor.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async run(data: BackupJobData): Promise<void> {
    const record = await this.prisma.backup.findUnique({ where: { id: data.backupId } });
    if (!record || record.status !== "running") {
      this.log.warn(`备份 ${data.backupId} 非 running（${record?.status ?? "missing"}），跳过`);
      return;
    }

    const dir = resolve(env.backup.dir, data.backupId);
    const dumpFile = join(dir, "kh.dump");
    const objectsDir = join(dir, "objects");

    try {
      await mkdir(dir, { recursive: true });

      const dumpStarted = Date.now();
      await this.pgDump(dumpFile);
      const dumpBytes = (await stat(dumpFile)).size;

      const objects = await this.mirrorObjects(objectsDir);
      const counts = await this.counts();
      const pgVersion = await this.pgVersion();
      const embedModels = await this.prisma.$queryRaw<{ embed_model: string }[]>`
        SELECT DISTINCT embed_model FROM chunks WHERE embed_model IS NOT NULL ORDER BY embed_model`;

      const manifest = {
        format: "kh-backup-v1",
        createdAt: new Date().toISOString(),
        kind: data.kind,
        database: {
          file: "kh.dump",
          format: "pg_custom",
          bytes: dumpBytes,
          container: env.backup.pgContainer,
          database: env.backup.pgDatabase,
          pgVersion,
          dumpMs: Date.now() - dumpStarted,
        },
        objects: {
          driver: env.storage.driver,
          path: "objects",
          files: objects.files,
          bytes: objects.bytes,
          skipped: objects.skipped,
        },
        counts,
        embedModels: embedModels.map((r) => r.embed_model),
      };
      await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

      await this.prisma.backup.update({
        where: { id: data.backupId },
        data: {
          status: "success",
          storagePath: dir,
          manifest,
          finishedAt: new Date(),
          errorMessage: null,
        },
      });
      this.log.log(
        `备份成功 ${data.backupId} dump=${dumpBytes}B objects=${objects.files}/${objects.bytes}B → ${dir}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.prisma.backup
        .update({
          where: { id: data.backupId },
          data: { status: "failed", errorMessage: message, finishedAt: new Date() },
        })
        .catch(() => undefined);
      this.log.error(`备份失败 ${data.backupId}: ${message}`);
    }
  }

  /** 容器内的 pg_dump 与服务端版本一致，避免客户端/服务端协议错配。 */
  private pgDump(target: string): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        "docker",
        [
          "exec",
          env.backup.pgContainer,
          "pg_dump",
          "-U",
          env.backup.pgUser,
          "-d",
          env.backup.pgDatabase,
          "--format=custom",
          "--no-owner",
          "--no-privileges",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const out = createWriteStream(target);
      let stderr = "";
      child.stdout.pipe(out);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (err) => {
        out.destroy();
        reject(new Error(`无法执行 docker/pg_dump: ${err.message}`));
      });
      child.on("close", (code) => {
        out.end();
        out.on("close", () => {
          if (code === 0) resolvePromise();
          else reject(new Error(`pg_dump 退出码 ${code}: ${stderr.trim().slice(0, 800)}`));
        });
      });
    });
  }

  /**
   * 对象镜像：fs 驱动直接 cp 目录；minio/S3 驱动没有可 cp 的本地目录，
   * 按 objects.storage_key 逐条经存储端口取回字节写入备份目录（键即相对路径，内容寻址）。
   */
  private async mirrorObjects(dest: string): Promise<MirrorStats> {
    await mkdir(dest, { recursive: true });
    if (env.storage.driver !== "fs") return await this.mirrorViaPort(dest);
    const root = resolve(env.storage.fsRoot);
    try {
      const info = await stat(root);
      if (!info.isDirectory()) throw new Error(`对象根不是目录: ${root}`);
      await cp(root, dest, { recursive: true, force: false, errorOnExist: false });
      return { ...(await dirStats(dest)), skipped: 0 };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { files: 0, bytes: 0, skipped: 0 };
      throw err;
    }
  }

  /** 字节缺失（上传与登记非同事务）只记账不失败：与 fs 驱动"目录里有什么就备什么"一致。 */
  private async mirrorViaPort(dest: string): Promise<MirrorStats> {
    const rows = await this.prisma.object.findMany({
      select: { storageKey: true },
      distinct: ["storageKey"],
    });
    const root = resolve(dest);
    let bytes = 0;
    let skipped = 0;
    for (const row of rows) {
      const target = resolve(root, row.storageKey);
      if (!target.startsWith(root + sep)) continue;
      try {
        const body = await this.storage.get(row.storageKey);
        await mkdir(resolve(target, ".."), { recursive: true });
        await writeFile(target, body);
        bytes += body.byteLength;
      } catch (err) {
        if (!(err instanceof ObjectMissingError)) throw err;
        skipped += 1;
      }
    }
    return { files: rows.length - skipped, bytes, skipped };
  }

  private async counts(): Promise<Record<string, number>> {
    const [users, spaces, pages, objects, chunks, chatSessions, citations, ingestionJobs] =
      await this.prisma.$transaction([
        this.prisma.user.count(),
        this.prisma.space.count(),
        this.prisma.page.count(),
        this.prisma.object.count(),
        this.prisma.chunk.count(),
        this.prisma.chatSession.count(),
        this.prisma.messageCitation.count(),
        this.prisma.ingestionJob.count(),
      ]);
    return { users, spaces, pages, objects, chunks, chatSessions, citations, ingestionJobs };
  }

  private async pgVersion(): Promise<string> {
    const rows = await this.prisma.$queryRaw<{ version: string }[]>`SELECT version() AS version`;
    return rows[0]?.version?.split(" on ")[0] ?? "unknown";
  }
}

async function dirStats(root: string): Promise<FileStats> {
  let files = 0;
  let bytes = 0;
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = join(root, entry.name);
    if (entry.isDirectory()) {
      const sub = await dirStats(target);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += (await stat(target)).size;
    }
  }
  return { files, bytes };
}