import type { Readable } from "node:stream";

export const STORAGE = Symbol("KH_STORAGE");

/**
 * 对象存储端口：键由内容 sha256 派生（内容寻址），文件名不参与路径，
 * 因此同一字节流必然落在同一键上，天然与 objects.sha256 去重一致。
 * 驱动可替换：fs（本地文件系统，默认）/ minio（镜像可达后新增同类）。
 */
export interface StoragePort {
  put(key: string, body: Buffer): Promise<void>;
  /**
   * 读取对象字节。put 与 objects 行登记不是同一事务，字节可能缺失，
   * 缺失时抛 ObjectMissingError 而不是让调用方看到 ENOENT。
   */
  get(key: string): Promise<Buffer>;
  /** 删除对象字节；键不存在视为成功（回收站清理与无引用对象回收）。 */
  remove(key: string): Promise<void>;
  /** 对象字节数；缺失抛 ObjectMissingError。Range 响应需要真实大小而非 DB 登记值。 */
  stat(key: string): Promise<{ size: number }>;
  /** 流式读取；start/end 均为含端点字节偏移（与 fs createReadStream 一致），缺省整文件。 */
  getStream(key: string, opts?: { start?: number; end?: number }): Promise<Readable>;
  /**
   * 是否支持预签名直传/分片（M2-A A.4）。fs 驱动 false：client/config resumableUpload=false，
   * APP 走 M1 中转；下面这组方法仅在 true 时被调用，fs 实现一律抛错兜底。
   */
  readonly resumable: boolean;
  /**
   * 生成 PUT 预签名 URL（query 认证，SigV4）。基址用内外网双地址的公网端点。
   * 带 uploadId+partNumber 时签的是分片上传子资源；否则签整对象 PUT。
   */
  presignPut(key: string, expiresSec: number, opts?: { uploadId?: string; partNumber?: number }): string;
  /** 初始化分片上传，返回存储侧 uploadId（XML InitiateMultipartUploadResult）。 */
  createMultipart(key: string): Promise<{ uploadId: string }>;
  /** 提交分片清单完成合并（XML CompleteMultipartUpload）；etag 不含引号，内部补回。 */
  completeMultipart(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>;
  /** 中止分片上传，回收已传分片（DELETE ?uploadId）。 */
  abortMultipart(key: string, uploadId: string): Promise<void>;
  /** 列出已确认分片（XML ListPartsResult）；etag 去引号返回，供 complete 对账。 */
  listParts(key: string, uploadId: string): Promise<{ partNumber: number; etag: string; size: number }[]>;
  /** 服务端复制对象（CopyObject，x-amz-copy-source）：临时键 → 内容寻址键收口用。 */
  copy(srcKey: string, dstKey: string): Promise<void>;
}

export class ObjectMissingError extends Error {
  constructor(key: string) {
    super(`对象字节缺失: ${key}`);
    this.name = "ObjectMissingError";
  }
}
