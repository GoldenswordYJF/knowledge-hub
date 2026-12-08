-- 设计 05 6.10：Provider 自动发现快照仅由服务端写。
ALTER TABLE "model_providers" ADD COLUMN "discovered" jsonb NOT NULL DEFAULT '{}'::jsonb;