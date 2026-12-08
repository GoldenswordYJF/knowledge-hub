WITH uncertain AS (
  UPDATE pages p
     SET indexed_revision = NULL,
         indexed_content_hash = NULL
   WHERE p.indexed_revision = p.revision
     AND p.content->>'schema' IS DISTINCT FROM 'file-v1'
     AND trim(coalesce(p.content->>'markdown', '')) = ''
     AND NOT EXISTS (
       SELECT 1 FROM chunks c
        WHERE c.page_id = p.id AND c.index_version = p.index_version
     )
  RETURNING p.id, p.space_id, p.revision, p.index_version
)
INSERT INTO knowledge_dirty_pages
  (page_id, space_id, page_revision, index_version, content_hash, reason, dirty_at, attempts, next_attempt_at)
SELECT u.id, u.space_id, u.revision, u.index_version,
       encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex'),
       'index_failed', now(), 0, NULL
  FROM uncertain u
  JOIN pages p ON p.id = u.id
ON CONFLICT (page_id) DO UPDATE SET
  space_id = EXCLUDED.space_id,
  page_revision = EXCLUDED.page_revision,
  index_version = EXCLUDED.index_version,
  content_hash = EXCLUDED.content_hash,
  reason = 'index_failed',
  dirty_at = now(),
  attempts = 0,
  next_attempt_at = NULL;
