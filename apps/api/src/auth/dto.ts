import { IsEmail, IsString, MinLength } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";

export class LoginDto {
  @ApiProperty({ example: "admin@kh.local", description: "登录邮箱" })
  @IsEmail({}, { message: "邮箱格式不正确" })
  email!: string;

  @ApiProperty({ example: "change_me_admin", description: "登录密码" })
  @IsString()
  @MinLength(1, { message: "密码不能为空" })
  password!: string;
}

export class ChangePasswordDto {
  @ApiProperty({ description: "当前密码" })
  @IsString()
  @MinLength(1, { message: "原密码不能为空" })
  currentPassword!: string;

  @ApiProperty({ minLength: 10, description: "新密码，至少 10 位" })
  @IsString()
  @MinLength(10, { message: "新密码至少 10 位" })
  newPassword!: string;
}
