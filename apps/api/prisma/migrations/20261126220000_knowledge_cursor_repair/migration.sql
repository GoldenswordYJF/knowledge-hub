ALTER TABLE spaces ADD COLUMN curation_version BIGINT NOT NULL DEFAULT 0;

INSERT INTO ingestion_jobs (id, page_id, kind, status, created_at, updated_at)
SELECT gen_random_uuid(), p.id, 'note', 'queued', now() - interval '3 minutes', now() - interval '3 minutes'
  FROM pages p
  JOIN knowledge_dirty_pages d ON d.page_id = p.id
 WHERE d.reason = 'index_failed'
   AND p.indexed_revision IS DISTINCT FROM p.revision
   AND NOT EXISTS (
     SELECT 1 FROM ingestion_jobs j
      WHERE j.page_id = p.id AND j.status IN ('queued','parsing','chunking','embedding','paused','indexing')
   );
