-- STS/ColBERT 文档 token 存储列（float16-le 字节；未编码的 chunk 保持 NULL，STS 召回路据此自然降级）。
ALTER TABLE "chunks" ADD COLUMN "sts_tokens" bytea;
ALTER TABLE "chunks" ADD COLUMN "sts_token_count" integer;
