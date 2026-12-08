import { IsUUID } from "class-validator";

export class SuggestTitleDto {
  @IsUUID()
  pageId!: string;
}
