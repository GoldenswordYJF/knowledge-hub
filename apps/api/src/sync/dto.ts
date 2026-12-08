import { IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from "class-validator";

/** POST /sync/bootstrap（契约 04 §5.11）：首请求无 cursor，续页带上一次 nextCursor。 */
export class SyncBootstrapDto {
  @IsUUID()
  spaceId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  cursor?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  limit?: number;
}