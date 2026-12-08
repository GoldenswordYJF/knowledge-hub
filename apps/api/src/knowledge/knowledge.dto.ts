import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";

export class KnowledgeReviewDto {
  @IsIn(["pending", "confirmed", "rejected"])
  status!: "pending" | "confirmed" | "rejected";

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  @IsOptional()
  @IsUUID()
  expectedRunId?: string;
}

export const KNOWLEDGE_RELATION_KEY = /^[0-9a-f]{64}$/;

export function validRelationKey(value: string): boolean {
  return KNOWLEDGE_RELATION_KEY.test(value);
}
