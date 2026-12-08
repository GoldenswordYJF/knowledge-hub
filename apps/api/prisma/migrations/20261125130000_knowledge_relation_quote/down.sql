ALTER TABLE knowledge_relation_evidence DROP CONSTRAINT knowledge_relation_evidence_span_check;
ALTER TABLE knowledge_relation_evidence DROP CONSTRAINT knowledge_relation_evidence_hash_check;
ALTER TABLE knowledge_relation_evidence DROP COLUMN quote;
ALTER TABLE knowledge_relation_evidence DROP COLUMN quote_hash;
ALTER TABLE knowledge_relation_evidence DROP COLUMN start_offset;
ALTER TABLE knowledge_relation_evidence DROP COLUMN end_offset;

CREATE OR REPLACE FUNCTION kh_knowledge_relation_evidence_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r knowledge_relations%ROWTYPE; s knowledge_evidence%ROWTYPE; d knowledge_evidence%ROWTYPE;
BEGIN
  SELECT * INTO r FROM knowledge_relations WHERE id = NEW.relation_id;
  SELECT * INTO s FROM knowledge_evidence WHERE id = NEW.src_evidence_id;
  SELECT * INTO d FROM knowledge_evidence WHERE id = NEW.dst_evidence_id;
  IF r.id IS NULL OR s.id IS NULL OR d.id IS NULL THEN RAISE EXCEPTION 'relation evidence endpoint missing'; END IF;
  IF s.run_id <> r.run_id OR d.run_id <> r.run_id OR s.node_id <> r.src_node_id OR d.node_id <> r.dst_node_id THEN
    RAISE EXCEPTION 'relation evidence endpoint mismatch';
  END IF;
  IF s.page_id <> d.page_id OR s.chunk_id IS DISTINCT FROM d.chunk_id OR s.index_version <> d.index_version
     OR s.page_revision <> d.page_revision OR s.content_hash <> d.content_hash THEN
    RAISE EXCEPTION 'relation evidence must share one page chunk version';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION kh_knowledge_relation_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.relation_id, NEW.src_evidence_id, NEW.dst_evidence_id)
     IS DISTINCT FROM (OLD.relation_id, OLD.src_evidence_id, OLD.dst_evidence_id) THEN
    RAISE EXCEPTION 'knowledge relation evidence identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
