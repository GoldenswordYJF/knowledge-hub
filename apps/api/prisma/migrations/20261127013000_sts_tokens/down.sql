-- 回滚：删除 STS token 存储列（纯元数据级，不重写表）。
ALTER TABLE "chunks" DROP COLUMN "sts_token_count";
ALTER TABLE "chunks" DROP COLUMN "sts_tokens";
