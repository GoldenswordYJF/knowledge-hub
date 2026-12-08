import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from "class-validator";

export const PROVIDER_KINDS = ["chat", "embedding", "rerank"] as const;
export const ROUTE_PURPOSES = ["chat", "assist", "embedding", "rerank", "organize", "knowledge_extract"] as const;

export class DiscoverDto {
  @IsString()
  @Length(1, 500)
  baseUrl!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  apiKey?: string;
}

export class CreateProviderDto {
  @IsString()
  @Length(1, 80)
  name!: string;

  @IsIn(PROVIDER_KINDS)
  kind!: (typeof PROVIDER_KINDS)[number];

  @IsString()
  @Length(1, 500)
  baseUrl!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  apiKey?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** 云端 Provider 需按空间审批后才能调用；缺省按私网主机自动判断。 */
  @IsOptional()
  @IsBoolean()
  cloud?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  models?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  embedModel?: string;

  @IsOptional()
  @IsObject()
  overrides?: Record<string, unknown>;
}

export class UpdateProviderDto {
  @IsOptional()
  @IsString()
  @Length(1, 80)
  name?: string;

  @IsOptional()
  @IsIn(PROVIDER_KINDS)
  kind?: (typeof PROVIDER_KINDS)[number];

  @IsOptional()
  @IsString()
  @Length(1, 500)
  baseUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  apiKey?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  cloud?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  models?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  embedModel?: string;

  @IsOptional()
  @IsObject()
  overrides?: Record<string, unknown>;
}

export class PutRouteDto {
  /** M1 仅接受 global；非 global 的 400 码在服务层按用途区分。 */
  @IsOptional()
  @IsString()
  scopeType?: string;

  @IsOptional()
  @IsString()
  scopeId?: string;

  @IsIn(ROUTE_PURPOSES)
  purpose!: (typeof ROUTE_PURPOSES)[number];

  @IsString()
  @Length(1, 200)
  providerId!: string;

  @IsString()
  @Length(1, 200)
  model!: string;

  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;
}