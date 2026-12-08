-- M2-A A.6：推送设备登记（契约 04 §5.12）。通道默认关，本表只存登记，不含发送链路。
-- token 明文不落库：token_hash 为 HMAC（独立 HKDF 域）作幂等键，token_encrypted 为 AES-GCM 密文。
CREATE TABLE "push_devices" (
  "id" uuid PRIMARY KEY,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_id" varchar(120) NOT NULL,
  "device_session_id" uuid REFERENCES "device_sessions"("id") ON DELETE CASCADE,
  "platform" varchar(32) NOT NULL,
  "token_hash" varchar(64) NOT NULL,
  "token_encrypted" text NOT NULL,
  "created_at" timestamptz(6) NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz(6) NOT NULL DEFAULT now()
);

-- deviceId 是客户端设备标识（user 内唯一）；token_hash 是幂等键（密文每次不同不可比）。
CREATE UNIQUE INDEX "push_devices_user_device_uidx" ON "push_devices"("user_id", "device_id");
CREATE UNIQUE INDEX "push_devices_user_token_uidx" ON "push_devices"("user_id", "token_hash");
CREATE INDEX "push_devices_session_idx" ON "push_devices"("device_session_id");