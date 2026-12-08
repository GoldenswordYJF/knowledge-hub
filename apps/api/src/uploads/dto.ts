import { IsOptional, IsString, IsUUID, MaxLength, IsInt, Min, Matches, IsIn, ValidateNested, IsArray, ArrayMaxSize } from "class-validator";
import { Type } from "class-transformer";

export class CreateUploadDto {
  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

/** M2-A A.4 预签名直传初始化（契约 04 §5.5）。objectKey 服务端生成，禁客户端指定。 */
export class InitUploadDto {
  @IsString()
  @MaxLength(180)
  filename!: string;

  @IsString()
  @MaxLength(200)
  mime!: string;

  @IsInt()
  @Min(1)
  size!: number;

  @Matches(/^[0-9a-f]{64}$/, { message: "sha256 须为 64 位小写十六进制" })
  sha256!: string;

  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsIn(["single", "multipart"])
  mode?: "single" | "multipart";
}

export class CompletePartDto {
  @IsInt()
  @Min(1)
  partNumber!: number;

  @IsString()
  @MaxLength(200)
  etag!: string;
}

/** complete：sha256 必填；parts 对单文件可省略（服务端以 listParts 对账，不信客户端自报）。 */
export class CompleteUploadDto {
  @Matches(/^[0-9a-f]{64}$/, { message: "sha256 须为 64 位小写十六进制" })
  sha256!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => CompletePartDto)
  parts?: CompletePartDto[];
}

/** 控制器从 multer 收到的文件（自带类型声明，避免依赖 Express 全局命名空间）。 */
export interface UploadFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface UploadResult {
  pageId: string;
  objectId: string;
  jobId: string;
  /** 命中同字节对象（sha256 去重）时为 true。 */
  deduped: boolean;
  /** 文本类文件已直接取正文并触发索引；二进制待解析 Worker。 */
  parsed: boolean;
}
