-- C.0 / 设计 05 §6.6：候选空间与例外页按 user_id 反查，主键均不以 user_id 前导。
CREATE INDEX IF NOT EXISTS "space_members_user_idx" ON "space_members" ("user_id");
CREATE INDEX IF NOT EXISTS "page_acl_user_idx" ON "page_acl" ("user_id");