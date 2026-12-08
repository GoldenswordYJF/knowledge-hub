import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from "class-validator";
import { Type } from "class-transformer";

export const JOB_ACTIVE_STATUS = [
  "queued",
  "parsing",
  "chunking",
  "embedding",
  "indexing",
  "paused",
] as const;

export class RebuildIndexDto {
  @IsIn(["page", "space", "all"])
  scope!: "page" | "space" | "all";

  @IsOptional()
  @IsUUID()
  pageId?: string;

  @IsOptional()
  @IsUUID()
  spaceId?: string;

  /** 换嵌入模型重建（验收 7.7 第 9 行）；缺省沿用当前配置。 */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  embedModel?: string;

  /**
   * 人工触发一次 OCR：只接受 `"ocr"`（写 `false` 是调用方的 bug，400 比静默忽略更有用），
   * 且仅 `scope=page` + 图片/PDF 的 file 页可用；只允许一个在跑，不做批量。
   */
  @IsOptional()
  @IsIn(["ocr"])
  forceOcr?: "ocr";
}

export class ListJobsDto {
  @IsOptional()
  @IsIn(["queued", "parsing", "chunking", "embedding", "indexing", "paused", "ready", "failed", "cancelled"])
  status?: string;

  @IsOptional()
  @IsUUID()
  pageId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;
}
