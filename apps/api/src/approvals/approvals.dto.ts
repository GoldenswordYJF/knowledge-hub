import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from "class-validator";

export const APPROVAL_TYPES = ["cloud_model"] as const;
export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
  "revoked",
] as const;
export const CLOUD_PURPOSES = ["chat", "assist", "organize", "rerank"] as const;

export class CreateApprovalDto {
  @IsIn(APPROVAL_TYPES)
  type!: (typeof APPROVAL_TYPES)[number];

  @IsOptional()
  @IsIn(["space"])
  targetType?: "space";

  @IsUUID()
  targetId!: string;

  @IsObject()
  payload!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;

  /** 有效期天数；缺省 90 天。 */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  validDays?: number;
}

export class ApproveApprovalDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class RejectApprovalDto {
  @IsString()
  @Length(1, 1000)
  comment!: string;
}

export class RevokeApprovalDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ApprovalListQuery {
  @IsOptional()
  @IsIn(APPROVAL_STATUSES)
  status?: (typeof APPROVAL_STATUSES)[number];

  @IsOptional()
  @IsIn(APPROVAL_TYPES)
  type?: (typeof APPROVAL_TYPES)[number];

  @IsOptional()
  @IsString()
  mine?: string;
}