DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM model_routes WHERE purpose = 'knowledge_extract') THEN
    RAISE EXCEPTION 'remove knowledge_extract model routes before rollback';
  END IF;
END
$$;

DROP TABLE IF EXISTS knowledge_relation_evidence CASCADE;
DROP TABLE IF EXISTS knowledge_relations CASCADE;
DROP TABLE IF EXISTS knowledge_evidence CASCADE;
DROP TABLE IF EXISTS knowledge_run_pages CASCADE;
DROP TABLE IF EXISTS knowledge_dirty_pages CASCADE;
DROP TABLE IF EXISTS knowledge_relation_reviews CASCADE;
DROP TABLE IF EXISTS knowledge_node_reviews CASCADE;
DROP TABLE IF EXISTS knowledge_node_aliases CASCADE;
DROP TABLE IF EXISTS knowledge_nodes CASCADE;
DROP TABLE IF EXISTS knowledge_graph_publications CASCADE;
DROP TABLE IF EXISTS knowledge_graph_runs CASCADE;

DROP FUNCTION IF EXISTS kh_knowledge_publication_check() CASCADE;
DROP FUNCTION IF EXISTS kh_knowledge_scope_check() CASCADE;
DROP FUNCTION IF EXISTS kh_knowledge_relation_evidence_immutable() CASCADE;
DROP FUNCTION IF EXISTS kh_knowledge_relation_evidence_check() CASCADE;
DROP FUNCTION IF EXISTS kh_knowledge_evidence_immutable() CASCADE;

ALTER TABLE pages DROP COLUMN IF EXISTS indexed_content_hash;
ALTER TABLE pages DROP COLUMN IF EXISTS indexed_revision;
ALTER TABLE spaces DROP COLUMN IF EXISTS graph_generation;

ALTER TABLE model_routes DROP CONSTRAINT model_routes_purpose_check;
ALTER TABLE model_routes ADD CONSTRAINT model_routes_purpose_check
  CHECK (purpose IN ('chat','assist','embedding','rerank','organize'));
