import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, Min } from "class-validator";
import { Type } from "class-transformer";

export class RelatedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class GraphQueryDto {
  /** 逗号分隔的空间 id；缺省为全部可见空间。 */
  @IsOptional()
  @IsString()
  spaceIds?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(20)
  @Max(500)
  limit?: number;

  /** 逗号分隔的边类型：link,semantic,topic。 */
  @IsOptional()
  @IsString()
  kinds?: string;

  /** 视图层：doc=文档级（默认），topic=L1 话题级。 */
  @IsOptional()
  @IsIn(["doc", "topic"])
  mode?: "doc" | "topic";
}

export class GraphRebuildDto {
  @IsOptional()
  @IsUUID()
  spaceId?: string;
}