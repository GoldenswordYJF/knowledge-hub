DROP INDEX IF EXISTS knowledge_dirty_pages_due_idx;
ALTER TABLE knowledge_dirty_pages DROP CONSTRAINT IF EXISTS knowledge_dirty_pages_attempts_check;
ALTER TABLE knowledge_dirty_pages DROP COLUMN IF EXISTS next_attempt_at;
ALTER TABLE knowledge_dirty_pages DROP COLUMN IF EXISTS attempts;
