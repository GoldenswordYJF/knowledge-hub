import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";

export class CreateCrawlDto {
  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  /** 单次上限另有 env 兜底；这里放宽到 50，避免装饰器与运行配置打架。 */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(2048, { each: true })
  urls!: string[];
}

export class CreateClipDto {
  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  @IsString()
  @MaxLength(2048)
  url!: string;
}