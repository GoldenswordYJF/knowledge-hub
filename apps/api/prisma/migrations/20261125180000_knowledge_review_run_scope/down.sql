DELETE FROM knowledge_node_reviews a USING knowledge_node_reviews b
 WHERE a.node_id = b.node_id AND (COALESCE(a.reviewed_at, '-infinity'::timestamptz), a.run_id) < (COALESCE(b.reviewed_at, '-infinity'::timestamptz), b.run_id);
ALTER TABLE knowledge_node_reviews DROP CONSTRAINT IF EXISTS knowledge_node_reviews_pkey;
ALTER TABLE knowledge_node_reviews ADD CONSTRAINT knowledge_node_reviews_pkey PRIMARY KEY (node_id);
ALTER TABLE knowledge_node_reviews DROP CONSTRAINT IF EXISTS knowledge_node_reviews_run_fk;
ALTER TABLE knowledge_node_reviews DROP COLUMN IF EXISTS run_id;

DELETE FROM knowledge_relation_reviews a USING knowledge_relation_reviews b
 WHERE a.relation_key = b.relation_key AND (COALESCE(a.reviewed_at, '-infinity'::timestamptz), a.run_id) < (COALESCE(b.reviewed_at, '-infinity'::timestamptz), b.run_id);
ALTER TABLE knowledge_relation_reviews DROP CONSTRAINT IF EXISTS knowledge_relation_reviews_pkey;
ALTER TABLE knowledge_relation_reviews ADD CONSTRAINT knowledge_relation_reviews_pkey PRIMARY KEY (relation_key);
ALTER TABLE knowledge_relation_reviews DROP CONSTRAINT IF EXISTS knowledge_relation_reviews_run_fk;
ALTER TABLE knowledge_relation_reviews DROP COLUMN IF EXISTS run_id;

ALTER TABLE knowledge_run_pages DROP COLUMN IF EXISTS retry_deferred_at;
