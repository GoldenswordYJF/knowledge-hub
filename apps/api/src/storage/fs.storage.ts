import { createReadStream, promises as fs } from "node:fs";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { ObjectMissingError, type StoragePort } from "./storage.port";

/** 本地文件系统驱动：无需外部服务即可跑通上传链路（MinIO 不可达时的缺省）。 */
export class FsStorage implements StoragePort {
  /** fs 无预签名能力：client/config resumableUpload=false，APP 走 M1 中转（A.4 回滚口径）。 */
  readonly resumable = false;
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private unsupported(): never {
    throw new Error("fs 驱动不支持预签名直传/分片，请使用 M1 中转上传（STORAGE_DRIVER=minio 启用）");
  }

  presignPut(): string {
    return this.unsupported();
  }
  async createMultipart(): Promise<{ uploadId: string }> {
    return this.unsupported();
  }
  async completeMultipart(): Promise<void> {
    return this.unsupported();
  }
  async abortMultipart(): Promise<void> {
    return this.unsupported();
  }
  async listParts(): Promise<{ partNumber: number; etag: string; size: number }[]> {
    return this.unsupported();
  }
  async copy(): Promise<void> {
    return this.unsupported();
  }

  /** 读取对象字节：先解析路径再校验仍在 root 内，与 put 同一套越界防护。 */
  async get(key: string): Promise<Buffer> {
    const target = path.resolve(this.root, key);
    if (!target.startsWith(this.root + path.sep)) throw new Error(`非法对象键: ${key}`);
    try {
      return await fs.readFile(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ObjectMissingError(key);
      throw err;
    }
  }

  async put(key: string, body: Buffer): Promise<void> {
    const target = path.resolve(this.root, key);
    if (!target.startsWith(this.root + path.sep)) throw new Error(`非法对象键: ${key}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    // 先写临时文件再改名：并发上传同一 sha256 时不会暴露半截对象。
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, target);
  }

  async remove(key: string): Promise<void> {
    const target = this.resolveKey(key);
    await fs.rm(target, { force: true });
  }

  async stat(key: string): Promise<{ size: number }> {
    const target = this.resolveKey(key);
    try {
      const st = await fs.stat(target);
      return { size: st.size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ObjectMissingError(key);
      throw err;
    }
  }

  async getStream(key: string, opts?: { start?: number; end?: number }): Promise<Readable> {
    const target = this.resolveKey(key);
    try {
      await fs.stat(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ObjectMissingError(key);
      throw err;
    }
    return createReadStream(target, { start: opts?.start, end: opts?.end });
  }

  private resolveKey(key: string): string {
    const target = path.resolve(this.root, key);
    if (!target.startsWith(this.root + path.sep)) throw new Error(`非法对象键: ${key}`);
    return target;
  }
}
