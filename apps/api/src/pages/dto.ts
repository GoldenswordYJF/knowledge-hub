import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from "class-validator";
import { Type } from "class-transformer";

export class MarkdownBodyDto {
  @IsString()
  @MaxLength(200000)
  markdown!: string;
}

export class CreatePageDto {
  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsIn(["note", "file", "webclip"])
  type?: "note" | "file" | "webclip";

  @IsOptional()
  @IsString()
  @MaxLength(80)
  slug?: string;

  @IsOptional()
  @IsObject()
  content?: MarkdownBodyDto;
}

export class SaveContentDto {
  @IsString()
  @MaxLength(200000)
  markdown!: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;
}

export class PatchPageDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsIn(["draft", "published", "archived"])
  status?: "draft" | "published" | "archived";

  @IsOptional()
  @IsIn(["private", "pending", "rejected"])
  publicState?: "private" | "pending" | "rejected";
}

export class MovePageDto {
  @IsOptional()
  @IsUUID()
  parentId?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  position?: number;
}

export class BulkPageIdsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsUUID(undefined, { each: true })
  ids!: string[];
}

export class SetAclDto {
  @IsUUID()
  userId!: string;

  @IsIn(["viewer", "editor", "none"])
  level!: "viewer" | "editor" | "none";
}
