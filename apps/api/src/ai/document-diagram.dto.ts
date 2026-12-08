import { IsInt, IsOptional, IsString, IsUUID, Length, MaxLength, Min } from "class-validator";

export class GenerateDiagramDto {
  @IsUUID()
  pageId!: string;

  @IsString()
  @Length(1, 4000)
  prompt!: string;

  @IsOptional()
  @IsString()
  @MaxLength(12000)
  selectedText?: string;

  @IsInt()
  @Min(1)
  revision!: number;
}

export class StoreDiagramDto {
  @IsUUID()
  pageId!: string;

  @IsString()
  @Length(1, 256 * 1024)
  svg!: string;

  @IsInt()
  @Min(1)
  revision!: number;
}
