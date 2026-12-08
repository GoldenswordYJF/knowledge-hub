import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from "class-validator";
import { PAGE_KINDS } from "./intent";

const PAGE_TYPES = ["note", "file", "webclip"] as const;

/** 重复参数（a&a）或逗号分隔（a,b）都归一为数组。 */
function asArray({ value }: { value: unknown }): unknown {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return value;
}

export class SearchQueryDto {
  /** 关键词；单独浏览（只按时间/类别）时可空，但此时必须给出过滤条件。 */
  @IsOptional()
  @IsString()
  @Length(0, 200)
  q?: string;

  /** 窗口偏移（cursor 的十进制形式），两者取其一。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(200)
  offset?: number;

  @IsOptional()
  @IsString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /** 空间过滤；与可见空间取交集，不可见空间静默忽略（不泄漏存在性）。 */
  @IsOptional()
  @Transform(asArray)
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  spaceIds?: string[];

  @IsOptional()
  @Transform(asArray)
  @IsArray()
  @ArrayMaxSize(3)
  @IsIn(PAGE_TYPES, { each: true })
  types?: ("note" | "file" | "webclip")[];

  /** 文件类别（按源对象 mime 判定）；与 types 叠加。 */
  @IsOptional()
  @Transform(asArray)
  @IsArray()
  @ArrayMaxSize(PAGE_KINDS.length)
  @IsIn(PAGE_KINDS as readonly string[], { each: true })
  kind?: (typeof PAGE_KINDS)[number][];

  /** 上传时间窗（左闭右开）：YYYY-MM-DD 或 ISO 时间。 */
  @IsOptional()
  @IsString()
  since?: string;

  @IsOptional()
  @IsString()
  until?: string;
}

export class SuggestQueryDto {
  @IsString()
  @Length(1, 100)
  q!: string;
}