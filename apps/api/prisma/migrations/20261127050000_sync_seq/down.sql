-- M2-A A.5 回滚：新表独立 + 新列可弃（旧路不读 sync_seq）。
DROP TABLE IF EXISTS "page_tombstones";
DROP INDEX IF EXISTS "pages_sync_seq_idx";
ALTER TABLE "pages" DROP COLUMN IF EXISTS "sync_seq";
ALTER TABLE "spaces" DROP COLUMN IF EXISTS "sync_seq";