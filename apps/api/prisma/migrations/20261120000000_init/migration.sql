-- Knowledge Hub M1 初始结构（手写迁移，结构以此为准）
-- 覆盖 schema.prisma 的 22 张 M1 表 + 扩展 + citext/inet/vector/tsv 原生类型
-- + CHECK + 部分唯一索引 + HNSW/GIN + tsv 触发器。忠实于 docs/design/05-数据库设计.md。

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_jieba;   -- 提供 jiebacfg 文本搜索配置

-- ============ 身份 ============

CREATE TABLE "users" (
  "id" uuid NOT NULL,
  "email" citext NOT NULL,
  "name" text NOT NULL,
  "password_hash" text NOT NULL,
  "is_system_admin" boolean NOT NULL DEFAULT false,
  "kind" text NOT NULL DEFAULT 'member',
  "status" text NOT NULL DEFAULT 'active',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_login_at" timestamptz,
  CONSTRAINT "users_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "users_email_key" UNIQUE ("email"),
  CONSTRAINT "users_kind_check" CHECK ("kind" IN ('member','guest')),
  CONSTRAINT "users_status_check" CHECK ("status" IN ('active','disabled'))
);

CREATE TABLE "sessions" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "ip" inet,
  "user_agent" text,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sessions_token_hash_key" UNIQUE ("token_hash"),
  CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);
CREATE INDEX "sessions_user_idx" ON "sessions"("user_id");

CREATE TABLE "password_resets" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "created_by" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "password_resets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "password_resets_token_hash_key" UNIQUE ("token_hash"),
  CONSTRAINT "password_resets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
  CONSTRAINT "password_resets_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id")
);
CREATE INDEX "password_resets_user_idx" ON "password_resets"("user_id");

CREATE TABLE "invites" (
  "id" uuid NOT NULL,
  "token_hash" text NOT NULL,
  "email" citext,
  "role" text NOT NULL,
  "space_id" uuid,
  "expires_at" timestamptz NOT NULL,
  "created_by" uuid NOT NULL,
  "accepted_by" uuid,
  "accepted_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "invites_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "invites_token_hash_key" UNIQUE ("token_hash"),
  CONSTRAINT "invites_role_check" CHECK ("role" IN ('space_admin','editor','viewer','guest')),
  CONSTRAINT "invites_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id"),
  CONSTRAINT "invites_accepted_by_fkey" FOREIGN KEY ("accepted_by") REFERENCES "users"("id")
);

-- ============ 空间 ============

CREATE TABLE "spaces" (
  "id" uuid NOT NULL,
  "name" text NOT NULL,
  "slug" citext NOT NULL,
  "description" text,
  "kind" text NOT NULL DEFAULT 'internal',
  "owner_id" uuid NOT NULL,
  "acl_version" bigint NOT NULL DEFAULT 0,
  "archived_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "spaces_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "spaces_slug_key" UNIQUE ("slug"),
  CONSTRAINT "spaces_kind_check" CHECK ("kind" IN ('internal','public')),
  CONSTRAINT "spaces_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id")
);

ALTER TABLE "invites" ADD CONSTRAINT "invites_space_id_fkey"
  FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE;

CREATE TABLE "space_members" (
  "space_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "role" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "space_members_pkey" PRIMARY KEY ("space_id","user_id"),
  CONSTRAINT "space_members_role_check" CHECK ("role" IN ('admin','editor','viewer')),
  CONSTRAINT "space_members_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE,
  CONSTRAINT "space_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);

-- ============ 页面与权限例外 ============

CREATE TABLE "pages" (
  "id" uuid NOT NULL,
  "space_id" uuid NOT NULL,
  "parent_id" uuid,
  "type" text NOT NULL,
  "title" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "public_state" text NOT NULL DEFAULT 'private',
  "public_approved_by" uuid,
  "public_approved_at" timestamptz,
  "public_approved_revision" integer,
  "public_content_hash" text,
  "slug" citext,
  "index_version" integer NOT NULL DEFAULT 1,
  "content" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "revision" integer NOT NULL DEFAULT 1,
  "position" double precision NOT NULL DEFAULT 0,
  "created_by" uuid NOT NULL,
  "updated_by" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "deleted_at" timestamptz,
  CONSTRAINT "pages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pages_type_check" CHECK ("type" IN ('note','file','webclip')),
  CONSTRAINT "pages_status_check" CHECK ("status" IN ('draft','published','archived')),
  CONSTRAINT "pages_public_state_check" CHECK ("public_state" IN ('private','pending','public','rejected')),
  CONSTRAINT "pages_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "spaces"("id") ON DELETE CASCADE,
  CONSTRAINT "pages_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "pages"("id") ON DELETE RESTRICT,
  CONSTRAINT "pages_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id"),
  CONSTRAINT "pages_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id"),
  CONSTRAINT "pages_public_approved_by_fkey" FOREIGN KEY ("public_approved_by") REFERENCES "users"("id")
);
CREATE INDEX "pages_space_parent_idx" ON "pages"("space_id","parent_id","position") WHERE "deleted_at" IS NULL;
CREATE INDEX "pages_public_idx" ON "pages"("space_id","public_state") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "pages_space_slug_idx" ON "pages"("space_id","slug") WHERE "slug" IS NOT NULL AND "deleted_at" IS NULL;

CREATE TABLE "page_acl" (
  "page_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "level" text NOT NULL,
  "granted_by" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "page_acl_pkey" PRIMARY KEY ("page_id","user_id"),
  CONSTRAINT "page_acl_level_check" CHECK ("level" IN ('viewer','editor','none')),
  CONSTRAINT "page_acl_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE,
  CONSTRAINT "page_acl_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
  CONSTRAINT "page_acl_granted_by_fkey" FOREIGN KEY ("granted_by") REFERENCES "users"("id")
);

-- ============ 文件与对象 ============

CREATE TABLE "objects" (
  "id" uuid NOT NULL,
  "sha256" text NOT NULL,
  "mime" text NOT NULL,
  "size" bigint NOT NULL,
  "storage_key" text NOT NULL,
  "kind" text NOT NULL DEFAULT 'attachment',
  "created_by" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "objects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "objects_sha256_key" UNIQUE ("sha256"),
  CONSTRAINT "objects_storage_key_key" UNIQUE ("storage_key"),
  CONSTRAINT "objects_kind_check" CHECK ("kind" IN ('attachment','snapshot','preview','source')),
  CONSTRAINT "objects_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id")
);

CREATE TABLE "page_objects" (
  "page_id" uuid NOT NULL,
  "object_id" uuid NOT NULL,
  "role" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "page_objects_pkey" PRIMARY KEY ("page_id","object_id","role"),
  CONSTRAINT "page_objects_role_check" CHECK ("role" IN ('attachment','preview','source','snapshot')),
  CONSTRAINT "page_objects_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE,
  CONSTRAINT "page_objects_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "objects"("id") ON DELETE RESTRICT
);

-- ============ 解析与索引 ============

CREATE TABLE "ingestion_jobs" (
  "id" uuid NOT NULL,
  "page_id" uuid NOT NULL,
  "object_id" uuid,
  "kind" text NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "parser" text,
  "attempts" integer NOT NULL DEFAULT 0,
  "error_code" text,
  "error_message" text,
  "started_at" timestamptz,
  "finished_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ingestion_jobs_kind_check" CHECK ("kind" IN ('upload','clip','crawl','note','rebuild')),
  CONSTRAINT "ingestion_jobs_status_check" CHECK ("status" IN ('queued','parsing','chunking','embedding','paused','indexing','ready','failed','cancelled')),
  CONSTRAINT "ingestion_jobs_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE,
  CONSTRAINT "ingestion_jobs_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "objects"("id")
);
CREATE INDEX "ingestion_jobs_status_idx" ON "ingestion_jobs"("status","created_at");
CREATE UNIQUE INDEX "ingestion_jobs_active_page_idx" ON "ingestion_jobs"("page_id")
  WHERE "status" IN ('queued','parsing','chunking','embedding','paused','indexing');

CREATE TABLE "chunks" (
  "id" uuid NOT NULL,
  "page_id" uuid NOT NULL,
  "ordinal" integer NOT NULL,
  "index_version" integer NOT NULL DEFAULT 1,
  "title" text NOT NULL DEFAULT '',
  "heading_path" text NOT NULL DEFAULT '',
  "text" text NOT NULL,
  "token_count" integer NOT NULL,
  "anchor" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "embedding" vector(1024),
  "embed_model" text,
  "tsv" tsvector,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "chunks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chunks_page_id_ordinal_index_version_key" UNIQUE ("page_id","ordinal","index_version"),
  CONSTRAINT "chunks_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE
);
CREATE INDEX "chunks_page_idx" ON "chunks"("page_id","index_version");
CREATE INDEX "chunks_hnsw_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX "chunks_tsv_idx" ON "chunks" USING gin ("tsv");

CREATE FUNCTION "chunks_tsv_refresh"() RETURNS trigger AS $$
BEGIN
  NEW.tsv :=
    setweight(to_tsvector('jiebacfg', coalesce(NEW.title, '') || ' ' || coalesce(NEW.heading_path, '')), 'A') ||
    setweight(to_tsvector('jiebacfg', coalesce(NEW.text, '')), 'B');
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "chunks_tsv_trg" BEFORE INSERT OR UPDATE OF "text", "title", "heading_path" ON "chunks"
  FOR EACH ROW EXECUTE FUNCTION "chunks_tsv_refresh"();

-- ============ AI 问答 ============

CREATE TABLE "chat_sessions" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "scope" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "page_id" uuid,
  "title" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "chat_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chat_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
  CONSTRAINT "chat_sessions_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE SET NULL
);

CREATE TABLE "chat_messages" (
  "id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "role" text NOT NULL,
  "content" text NOT NULL,
  "model" text,
  "token_in" integer,
  "token_out" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chat_messages_role_check" CHECK ("role" IN ('user','assistant','system')),
  CONSTRAINT "chat_messages_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "chat_sessions"("id") ON DELETE CASCADE
);
CREATE INDEX "chat_messages_session_idx" ON "chat_messages"("session_id","created_at");

CREATE TABLE "message_citations" (
  "id" uuid NOT NULL,
  "message_id" uuid NOT NULL,
  "chunk_id" uuid,
  "page_id" uuid NOT NULL,
  "anchor" jsonb,
  "snippet" text,
  "rank" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "message_citations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "message_citations_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE,
  CONSTRAINT "message_citations_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "chunks"("id") ON DELETE SET NULL,
  CONSTRAINT "message_citations_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE
);
CREATE INDEX "message_citations_msg_idx" ON "message_citations"("message_id");

-- ============ 治理：审批与模型 ============

CREATE TABLE "approvals" (
  "id" uuid NOT NULL,
  "type" text NOT NULL,
  "target_type" text NOT NULL,
  "target_id" uuid,
  "requested_by" uuid NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "comment" text,
  "decided_by" uuid,
  "decided_at" timestamptz,
  "expires_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "approvals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "approvals_type_check" CHECK ("type" IN ('cloud_model','public_release','visitor_signup','share_link')),
  CONSTRAINT "approvals_target_type_check" CHECK ("target_type" IN ('space','page','user')),
  CONSTRAINT "approvals_status_check" CHECK ("status" IN ('pending','approved','rejected','expired','cancelled','revoked')),
  CONSTRAINT "approvals_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id"),
  CONSTRAINT "approvals_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id")
);
CREATE INDEX "approvals_queue_idx" ON "approvals"("status","type","created_at");
CREATE INDEX "approvals_target_idx" ON "approvals"("target_type","target_id");

CREATE TABLE "model_providers" (
  "id" uuid NOT NULL,
  "name" text NOT NULL,
  "kind" text NOT NULL,
  "base_url" text NOT NULL,
  "api_key_enc" text,
  "models" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "enabled" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "model_providers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "model_providers_name_key" UNIQUE ("name"),
  CONSTRAINT "model_providers_kind_check" CHECK ("kind" IN ('chat','embedding','rerank'))
);

CREATE TABLE "model_routes" (
  "id" uuid NOT NULL,
  "scope_type" text NOT NULL,
  "scope_id" text NOT NULL DEFAULT '',
  "purpose" text NOT NULL,
  "provider_id" uuid NOT NULL,
  "model" text NOT NULL,
  "params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "model_routes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "model_routes_scope_type_purpose_key" UNIQUE ("scope_type","scope_id","purpose"),
  CONSTRAINT "model_routes_scope_type_check" CHECK ("scope_type" IN ('global','env','space')),
  CONSTRAINT "model_routes_purpose_check" CHECK ("purpose" IN ('chat','assist','embedding','rerank','organize')),
  CONSTRAINT "model_routes_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "model_providers"("id")
);

-- ============ 通知 / 系统参数 / 备份 ============

CREATE TABLE "notifications" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "type" text NOT NULL,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "read_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);
CREATE INDEX "notifications_user_idx" ON "notifications"("user_id","read_at","created_at");

CREATE TABLE "system_settings" (
  "key" text NOT NULL,
  "value" jsonb NOT NULL,
  "updated_by" uuid,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "system_settings_pkey" PRIMARY KEY ("key"),
  CONSTRAINT "system_settings_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id")
);

CREATE TABLE "backups" (
  "id" uuid NOT NULL,
  "kind" text NOT NULL,
  "status" text NOT NULL DEFAULT 'running',
  "manifest" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "storage_path" text,
  "error_message" text,
  "created_by" uuid,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "finished_at" timestamptz,
  CONSTRAINT "backups_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "backups_kind_check" CHECK ("kind" IN ('manual','scheduled','pre_upgrade')),
  CONSTRAINT "backups_status_check" CHECK ("status" IN ('running','success','failed')),
  CONSTRAINT "backups_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id")
);
