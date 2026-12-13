import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  ValidateNested,
} from "class-validator";

export const PRIORITIES = ["low", "normal", "high"] as const;
export const STATUSES = ["inbox", "planned", "doing", "done", "cancelled"] as const;

export class CreateSecretaryTaskDto {
  @IsString() @Length(1, 120) title!: string;
  @IsOptional() @IsString() @MaxLength(2000) detail?: string;
  @IsOptional() @IsString() @MaxLength(40) dueAt?: string | null;
  @IsOptional() @IsIn(PRIORITIES) priority?: (typeof PRIORITIES)[number];
  @IsOptional() @IsUUID() parentTaskId?: string | null;
  @IsOptional() @IsString() @MaxLength(4000) sourceText?: string;
}

export class PatchSecretaryTaskDto {
  @IsOptional() @IsString() @Length(1, 120) title?: string;
  @IsOptional() @IsString() @MaxLength(2000) detail?: string;
  @IsOptional() @IsString() @MaxLength(40) dueAt?: string | null;
  @IsOptional() @IsIn(PRIORITIES) priority?: (typeof PRIORITIES)[number];
  @IsOptional() @IsUUID() parentTaskId?: string | null;
  @IsOptional() @IsIn(STATUSES) status?: (typeof STATUSES)[number];
  @IsOptional() @IsBoolean() force?: boolean;
}

export class DependenciesDto {
  @IsArray() @ArrayMaxSize(50) @IsUUID(undefined, { each: true }) dependsOn!: string[];
}

export class ExtractDto {
  @IsString() @Length(1, 4000) text!: string;
  @IsOptional() @IsString() @MaxLength(64) tz?: string;
}

export class DecomposeDto {
  @IsOptional() @IsString() @MaxLength(64) tz?: string;
  @IsOptional() @IsString() @MaxLength(500) hint?: string;
}

export class BulkTaskItemDto {
  @IsString() @Length(1, 120) title!: string;
  @IsOptional() @IsString() @MaxLength(2000) detail?: string;
  @IsOptional() @IsString() @MaxLength(40) dueAt?: string | null;
  @IsOptional() @IsIn(PRIORITIES) priority?: (typeof PRIORITIES)[number];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsInt({ each: true }) dependsOn?: number[];
}

export class BulkDto {
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => BulkTaskItemDto)
  tasks!: BulkTaskItemDto[];
  @IsOptional() @IsString() @MaxLength(4000) sourceText?: string;
  @IsOptional() @IsUUID() parentTaskId?: string | null;
}
