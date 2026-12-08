import { Module } from "@nestjs/common";
import { env } from "../config/env";
import { FsStorage } from "./fs.storage";
import { S3Storage } from "./s3.storage";
import { STORAGE, type StoragePort } from "./storage.port";

/** 按 STORAGE_DRIVER 选择驱动；缺省 fs，无需外部对象存储即可演示上传链路。 */
function buildStorage(): StoragePort {
  if (env.storage.driver === "minio") {
    return new S3Storage(env.minio);
  }
  return new FsStorage(env.storage.fsRoot);
}

@Module({
  providers: [{ provide: STORAGE, useFactory: buildStorage }],
  exports: [STORAGE],
})
export class StorageModule {}
