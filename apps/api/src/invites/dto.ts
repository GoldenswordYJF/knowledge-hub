import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MinLength,
} from "class-validator";

const INVITE_ROLES = ["space_admin", "editor", "viewer"] as const;

export class CreateInviteDto {
  @IsOptional()
  @IsEmail({}, { message: "邮箱格式不正确" })
  email?: string;

  @IsIn(INVITE_ROLES, { message: "邀请角色需为 space_admin/editor/viewer" })
  role!: (typeof INVITE_ROLES)[number];

  @IsOptional()
  @IsUUID()
  spaceId?: string;
}

export class AcceptInviteDto {
  @IsEmail({}, { message: "邮箱格式不正确" })
  email!: string;

  @IsString()
  @MinLength(10, { message: "密码至少 10 位" })
  @Matches(/(?=.*[A-Za-z])(?=.*\d)/, { message: "密码需同时包含字母和数字" })
  password!: string;
}
