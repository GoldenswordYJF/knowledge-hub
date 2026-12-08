import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from "class-validator";

const ROLES = ["admin", "editor", "viewer"] as const;
export type MemberRole = (typeof ROLES)[number];

export class CreateSpaceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/, {
    message: "slug 只允许小写字母/数字/连字符，长度 3-80",
  })
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsIn(["internal", "public"])
  kind?: "internal" | "public";
}

export class UpdateSpaceDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsIn(["internal", "public"])
  kind?: "internal" | "public";

  @IsOptional()
  @IsIn(["active", "archived"])
  status?: "active" | "archived";
}

export class AddMemberDto {
  @IsUUID()
  userId!: string;

  @IsIn(ROLES)
  role!: MemberRole;
}

export class UpdateMemberDto {
  @IsIn(ROLES)
  role!: MemberRole;
}
