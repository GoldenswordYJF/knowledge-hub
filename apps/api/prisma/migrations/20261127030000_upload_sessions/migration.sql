-- M2-A A.4：预签名分片直传/续传会话（契约 04 §5.5）。新表独立，回滚=drop。
CREATE TABLE "upload_sessions" (
  "id" uuid PRIMARY KEY,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "space_id" uuid NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE,
  "parent_id" uuid,
  "filename" text NOT NULL,
  "mime" text NOT NULL,
  "size" bigint NOT NULL,
  "sha256" text NOT NULL,
  "description" text,
  "mode" text NOT NULL CHECK ("mode" IN ('single','multipart')),
  "object_key" text NOT NULL,
  "part_size" integer NOT NULL,
  "total_parts" integer NOT NULL,
  "minio_upload_id" text,
  "status" text NOT NULL DEFAULT 'init' CHECK ("status" IN ('init','completing','completed','aborted','expired')),
  "completing_at" timestamptz(6),
  "page_id" uuid,
  "expires_at" timestamptz(6) NOT NULL,
  "idempotency_key" text,
  "created_at" timestamptz(6) NOT NULL DEFAULT now(),
  "updated_at" timestamptz(6) NOT NULL DEFAULT now()
);

-- 同用户同 Idempotency-Key 仅一会话：并发同键 init 由部分唯一索引裁决（评审 N3，check-then-act 缝闭合）。
-- Prisma schema 无法表达 WHERE 子句，仅存在于 SQL（先例：chat_messages_user_client_request_uidx）。
CREATE UNIQUE INDEX "upload_sessions_user_idem_uidx"
  ON "upload_sessions"("user_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX "upload_sessions_status_expires_idx" ON "upload_sessions"("status", "expires_at");
CREATE INDEX "upload_sessions_status_completing_idx" ON "upload_sessions"("status", "completing_at");

CREATE TABLE "upload_parts" (
  "session_id" uuid NOT NULL REFERENCES "upload_sessions"("id") ON DELETE CASCADE,
  "part_number" integer NOT NULL,
  "etag" text,
  "status" text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','confirmed')),
  "confirmed_at" timestamptz(6),
  PRIMARY KEY ("session_id", "part_number")
);