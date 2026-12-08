import { createHash } from "node:crypto";
import { normalizeKnowledgeName } from "./knowledge-extractor";

function relationPart(value: string | null): string {
  return normalizeKnowledgeName(value ?? "").replace(/\s+/g, "");
}

export function knowledgeRelationKey(spaceId: string, srcId: string, dstId: string, type: string, value: string | null, unit: string | null, condition: string | null): string {
  return createHash("sha256").update(JSON.stringify([spaceId, srcId, dstId, type, relationPart(value), relationPart(unit), relationPart(condition)]), "utf8").digest("hex");
}
