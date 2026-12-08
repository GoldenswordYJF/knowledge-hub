CREATE TABLE "device_sessions" (
  "id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "family_id" uuid NOT NULL,
  "device_name" text,
  "platform" text NOT NULL,
  "access_token_hash" char(64) NOT NULL,
  "access_expires_at" timestamptz NOT NULL,
  "refresh_expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "ip" text,
  "user_agent" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "device_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "device_sessions_family_id_key" UNIQUE ("family_id"),
  CONSTRAINT "device_sessions_access_token_hash_key" UNIQUE ("access_token_hash"),
  CONSTRAINT "device_sessions_access_hash_check" CHECK ("access_token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "device_sessions_expiry_check" CHECK ("refresh_expires_at" > "access_expires_at"),
  CONSTRAINT "device_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "device_sessions_user_revoked_seen_idx"
  ON "device_sessions" ("user_id", "revoked_at", "last_seen_at");

CREATE TABLE "device_refresh_tokens" (
  "id" uuid NOT NULL,
  "session_id" uuid NOT NULL,
  "token_hash" char(64) NOT NULL,
  "used_at" timestamptz,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "device_refresh_tokens_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "device_refresh_tokens_token_hash_key" UNIQUE ("token_hash"),
  CONSTRAINT "device_refresh_tokens_hash_check" CHECK ("token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "device_refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "device_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "device_refresh_tokens_session_expiry_idx"
  ON "device_refresh_tokens" ("session_id", "expires_at");

CREATE UNIQUE INDEX "device_refresh_tokens_one_active_idx"
  ON "device_refresh_tokens" ("session_id")
  WHERE "used_at" IS NULL;
