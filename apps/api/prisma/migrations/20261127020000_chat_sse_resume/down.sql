-- 回滚：新列可空、旧路不读，直接删除即回到 M1 行为。
-- user_id 删除丢失冗余归属（可由 session 重新推导），client_request_id 绑定关系不可恢复。
DROP INDEX IF EXISTS "chat_messages_stream_id_idx";
DROP INDEX IF EXISTS "chat_messages_user_client_request_uidx";
ALTER TABLE "chat_messages" DROP CONSTRAINT IF EXISTS "chat_messages_user_id_fkey";
ALTER TABLE "chat_messages" DROP COLUMN IF EXISTS "cancelled_at";
ALTER TABLE "chat_messages" DROP COLUMN IF EXISTS "assistant_id";
ALTER TABLE "chat_messages" DROP COLUMN IF EXISTS "stream_id";
ALTER TABLE "chat_messages" DROP COLUMN IF EXISTS "client_request_id";
ALTER TABLE "chat_messages" DROP COLUMN IF EXISTS "user_id";