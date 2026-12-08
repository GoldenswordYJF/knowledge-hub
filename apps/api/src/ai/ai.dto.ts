import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
} from "class-validator";
import { ApiPropertyOptional } from "@nestjs/swagger";

export class ChatDto {
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  spaceIds?: string[];

  @IsString()
  @Length(1, 4000)
  message!: string;

  @IsOptional()
  @IsIn(["qa"])
  mode?: "qa";

  @ApiPropertyOptional({
    format: "uuid",
    description: "APP 生成的 UUID；同一次回答重连复用（SSE 弱网续传绑定键，同用户唯一）",
  })
  @IsOptional()
  @IsUUID()
  clientRequestId?: string;
}

export class PageAskDto {
  @IsUUID()
  pageId!: string;

  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsString()
  @Length(1, 4000)
  message!: string;

  @ApiPropertyOptional({
    format: "uuid",
    description: "APP 生成的 UUID；同一次回答重连复用（SSE 弱网续传绑定键，同用户唯一）",
  })
  @IsOptional()
  @IsUUID()
  clientRequestId?: string;
}