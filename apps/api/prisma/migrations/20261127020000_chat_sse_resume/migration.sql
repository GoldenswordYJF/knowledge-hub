-- M2-A A.3：SSE 弱网续传绑定列（契约 04 §5.7）。
-- user_id 为冗余列（索引按文不可建），自 session 回填后置 NOT NULL。
ALTER TABLE "chat_messages" ADD COLUMN "user_id" uuid;
UPDATE "chat_messages" m SET "user_id" = s."user_id"
  FROM "chat_sessions" s WHERE m."session_id" = s."id";
ALTER TABLE "chat_messages" ALTER COLUMN "user_id" SET NOT NULL;
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "chat_messages" ADD COLUMN "client_request_id" uuid;
ALTER TABLE "chat_messages" ADD COLUMN "stream_id" uuid;
ALTER TABLE "chat_messages" ADD COLUMN "assistant_id" uuid;
ALTER TABLE "chat_messages" ADD COLUMN "cancelled_at" timestamptz(6);

-- 部分唯一索引：同用户同 clientRequestId 只绑一条用户消息（并发双发由索引裁决）。
-- Prisma schema 无法表达 WHERE 子句，仅存在于 SQL（先例：device_auth used_at 部分索引）。
CREATE UNIQUE INDEX "chat_messages_user_client_request_uidx"
  ON "chat_messages"("user_id", "client_request_id") WHERE "client_request_id" IS NOT NULL;
CREATE INDEX "chat_messages_stream_id_idx" ON "chat_messages"("stream_id");