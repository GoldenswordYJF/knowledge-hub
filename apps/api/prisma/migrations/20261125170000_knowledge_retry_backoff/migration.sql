ALTER TABLE knowledge_dirty_pages ADD COLUMN attempts integer NOT NULL DEFAULT 0;
ALTER TABLE knowledge_dirty_pages ADD COLUMN next_attempt_at timestamptz(6);
ALTER TABLE knowledge_dirty_pages ADD CONSTRAINT knowledge_dirty_pages_attempts_check CHECK (attempts >= 0);
CREATE INDEX knowledge_dirty_pages_due_idx ON knowledge_dirty_pages (space_id, attempts, next_attempt_at, dirty_at);
