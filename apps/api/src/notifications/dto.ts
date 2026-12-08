import { IsIn, IsString, MaxLength, MinLength } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";

/** M2-A A.6 推送登记（契约 04 §5.12）。deviceId 是客户端设备标识，与设备会话 id 非同一物。 */
export class RegisterPushDeviceDto {
  @ApiProperty({ maxLength: 4096, description: "FCM 注册 token（只存哈希与密文）" })
  @IsString()
  @MinLength(16)
  @MaxLength(4096)
  token!: string;

  @ApiProperty({ enum: ["android"] })
  @IsIn(["android"])
  platform!: "android";

  @ApiProperty({ maxLength: 120, description: "客户端设备标识（用户内唯一）" })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  deviceId!: string;
}