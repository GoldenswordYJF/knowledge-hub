-- M2-A A.4 回滚：新表独立，直接 drop（先子表后会话表）。
DROP TABLE IF EXISTS "upload_parts";
DROP TABLE IF EXISTS "upload_sessions";