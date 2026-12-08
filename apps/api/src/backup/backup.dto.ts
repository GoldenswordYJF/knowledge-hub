import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import type { BackupKind } from "@kh/shared";

const KINDS: BackupKind[] = ["manual", "scheduled", "pre_upgrade"];

export class CreateBackupDto {
  @IsOptional()
  @IsIn(KINDS)
  kind?: BackupKind;
}

export class ListBackupsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}