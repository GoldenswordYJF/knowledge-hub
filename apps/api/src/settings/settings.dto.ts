import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import {
  CRAWL_WHITELIST_LIMIT,
  REGISTRATION_VALUES,
  RETENTION_DAYS_LIMIT,
  UPLOAD_MAX_MB_LIMIT,
  type RegistrationValue,
} from "./settings.constants";

class UploadSettingsDto {
  @IsInt()
  @Min(1)
  @Max(UPLOAD_MAX_MB_LIMIT)
  maxMb!: number;
}

class CrawlSettingsDto {
  @IsArray()
  @ArrayMaxSize(CRAWL_WHITELIST_LIMIT)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  whitelist!: string[];
}

export class AppendCrawlWhitelistDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CRAWL_WHITELIST_LIMIT)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  hosts!: string[];
}

class PublicSettingsDto {
  @IsBoolean()
  requireApproval!: boolean;
}

class RetentionSettingsDto {
  @IsInt()
  @Min(1)
  @Max(RETENTION_DAYS_LIMIT)
  days!: number;
}

class GraphSettingsDto {
  @IsBoolean()
  crossSpace!: boolean;
}

class PushSettingsDto {
  @IsBoolean()
  enabled!: boolean;
}

export class PatchSettingsDto {
  @IsOptional()
  @IsIn(REGISTRATION_VALUES)
  registration?: RegistrationValue;

  @IsOptional()
  @ValidateNested()
  @Type(() => UploadSettingsDto)
  upload?: UploadSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => CrawlSettingsDto)
  crawl?: CrawlSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PublicSettingsDto)
  public?: PublicSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => RetentionSettingsDto)
  retention?: RetentionSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GraphSettingsDto)
  graph?: GraphSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PushSettingsDto)
  push?: PushSettingsDto;
}