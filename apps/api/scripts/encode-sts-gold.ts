/**
 * STS 编码批处理作业（一次性/幂等）：对指定空间里已有 embedding、尚未编码 sts_tokens 的 chunk，
 * 调用 sidecar /sts/encode 批量编码并回写 sts_tokens + sts_token_count。
 * 运行：DATABASE_URL=... STS_SPACE_ID=... ./node_modules/.bin/tsx scripts/encode-sts-gold.ts
 */
import { PrismaClient } from "@prisma/client";
import { stsEncode, type StsClientConfig } from "../src/common/sts.client";

const BATCH = 64;

function stsConfig(): StsClientConfig {
  return {
    baseUrl: process.env.STS_BASE_URL ?? `http://${process.env.KH_HOST_IP ?? "172.29.64.1"}:8083`,
    model: process.env.STS_MODEL ?? "jina-colbert-v2",
    revision: process.env.STS_REVISION ?? "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
    tokenizerHash: process.env.STS_TOKENIZER_HASH ?? "60aeacc24f3d75c34628dfee5b7fed4bcce9a55def52b49f62a0b09d65a44b0b",
    providerId: process.env.STS_PROVIDER_ID ?? "0190f000-0000-7000-8000-000000000001",
    dim: 128,
    queryTokens: 32,
    documentTokens: 512,
    queryTimeoutMs: 800,
    scoreTimeoutMs: 800,
  };
}

async function main() {
  const url = process.env.DATABASE_URL ?? "postgresql://kh:change_me_pg@localhost:5432/kh";
  const spaceId = process.env.STS_SPACE_ID ?? "01a1fd42-0644-729c-8214-0c413e4ceea7";
  const model = process.env.EMBED_MODEL ?? "qwen3-embedding-0.6b";
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const cfg = stsConfig();

  const rows = await prisma.$queryRaw<{ id: string; text: string }[]>`
    SELECT c.id, c.text
    FROM chunks c JOIN pages p ON p.id = c.page_id
    WHERE p.space_id = ${spaceId}::uuid
      AND c.embedding IS NOT NULL AND c.embed_model = ${model}
      AND c.sts_tokens IS NULL
    ORDER BY c.page_id, c.ordinal`;
  console.log(`to encode: ${rows.length}`);

  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const encoded = await stsEncode(batch.map((r) => r.text), cfg, 120_000);
    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < batch.length; i++) {
        await tx.$executeRawUnsafe(
          `UPDATE chunks SET sts_tokens = decode($1, 'base64'), sts_token_count = $2 WHERE id = $3::uuid`,
          encoded[i]!.tokenBytes.toString("base64"),
          encoded[i]!.tokenCount,
          batch[i]!.id,
        );
      }
    });
    console.log(`batch ${Math.floor(start / BATCH) + 1}: encoded ${batch.length}`);
  }
  console.log("done");
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
