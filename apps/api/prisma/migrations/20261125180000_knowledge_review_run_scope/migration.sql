ALTER TABLE knowledge_run_pages ADD COLUMN retry_deferred_at timestamptz(6);

ALTER TABLE knowledge_node_reviews ADD COLUMN run_id uuid;
UPDATE knowledge_node_reviews nr
   SET run_id = COALESCE(
     (SELECT r.id FROM knowledge_evidence e JOIN knowledge_graph_runs r ON r.id = e.run_id
       WHERE e.node_id = nr.node_id
       ORDER BY CASE WHEN r.id = p.active_run_id THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC LIMIT 1),
     n.created_in_run_id,
     (SELECT r.id FROM knowledge_graph_runs r WHERE r.space_id = n.space_id ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
   )
  FROM knowledge_nodes n
  LEFT JOIN knowledge_graph_publications p ON p.space_id = n.space_id
 WHERE nr.node_id = n.id;
DELETE FROM knowledge_node_reviews WHERE run_id IS NULL;
ALTER TABLE knowledge_node_reviews ALTER COLUMN run_id SET NOT NULL;
ALTER TABLE knowledge_node_reviews ADD CONSTRAINT knowledge_node_reviews_run_fk FOREIGN KEY (run_id) REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE;
ALTER TABLE knowledge_node_reviews DROP CONSTRAINT knowledge_node_reviews_pkey;
ALTER TABLE knowledge_node_reviews ADD CONSTRAINT knowledge_node_reviews_pkey PRIMARY KEY (node_id, run_id);

ALTER TABLE knowledge_relation_reviews ADD COLUMN run_id uuid;
UPDATE knowledge_relation_reviews rr
   SET run_id = COALESCE(
     (SELECT r.id FROM knowledge_relations kr JOIN knowledge_graph_runs r ON r.id = kr.run_id
       WHERE kr.relation_key = rr.relation_key
       ORDER BY CASE WHEN r.id = p.active_run_id THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC LIMIT 1)
   )
  FROM knowledge_relations rel
  LEFT JOIN knowledge_graph_publications p ON p.space_id = rel.space_id
 WHERE rr.relation_key = rel.relation_key;
DELETE FROM knowledge_relation_reviews WHERE run_id IS NULL;
ALTER TABLE knowledge_relation_reviews ALTER COLUMN run_id SET NOT NULL;
ALTER TABLE knowledge_relation_reviews ADD CONSTRAINT knowledge_relation_reviews_run_fk FOREIGN KEY (run_id) REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE;
ALTER TABLE knowledge_relation_reviews DROP CONSTRAINT knowledge_relation_reviews_pkey;
ALTER TABLE knowledge_relation_reviews ADD CONSTRAINT knowledge_relation_reviews_pkey PRIMARY KEY (relation_key, run_id);
