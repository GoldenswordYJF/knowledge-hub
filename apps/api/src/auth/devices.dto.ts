import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { LoginDto } from "./dto";

export class DeviceLoginDto extends LoginDto {
  @ApiPropertyOptional({ maxLength: 120, description: "用户可见设备名称" })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  deviceName?: string;

  @ApiProperty({ maxLength: 32, example: "android", description: "客户端平台" })
  @IsString()
  @MaxLength(32)
  platform!: string;
}

export class DeviceRefreshDto {
  @ApiProperty({ pattern: "^[0-9a-f]{64}$", description: "64 位十六进制刷新令牌" })
  @IsString()
  @Matches(/^[0-9a-f]{64}$/i, { message: "refresh token 格式不正确" })
  refreshToken!: string;
}
