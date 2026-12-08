ALTER TABLE knowledge_relation_evidence ADD COLUMN quote text;
ALTER TABLE knowledge_relation_evidence ADD COLUMN quote_hash char(64);
ALTER TABLE knowledge_relation_evidence ADD COLUMN start_offset integer;
ALTER TABLE knowledge_relation_evidence ADD COLUMN end_offset integer;

UPDATE knowledge_relation_evidence re
   SET quote = se.quote,
       quote_hash = se.quote_hash,
       start_offset = se.start_offset,
       end_offset = se.end_offset
  FROM knowledge_evidence se
 WHERE se.id = re.src_evidence_id;

ALTER TABLE knowledge_relation_evidence ALTER COLUMN quote SET NOT NULL;
ALTER TABLE knowledge_relation_evidence ALTER COLUMN quote_hash SET NOT NULL;
ALTER TABLE knowledge_relation_evidence ALTER COLUMN start_offset SET NOT NULL;
ALTER TABLE knowledge_relation_evidence ALTER COLUMN end_offset SET NOT NULL;

ALTER TABLE knowledge_relation_evidence ADD CONSTRAINT knowledge_relation_evidence_span_check
  CHECK (start_offset >= 0 AND end_offset > start_offset);
ALTER TABLE knowledge_relation_evidence ADD CONSTRAINT knowledge_relation_evidence_hash_check
  CHECK (length(quote_hash) = 64);

CREATE OR REPLACE FUNCTION kh_knowledge_relation_evidence_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r knowledge_relations%ROWTYPE; s knowledge_evidence%ROWTYPE; d knowledge_evidence%ROWTYPE; body text;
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
  IF NEW.quote_hash <> encode(sha256(convert_to(NEW.quote, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'relation evidence quote hash mismatch';
  END IF;
  IF s.chunk_id IS NOT NULL THEN
    SELECT text INTO body FROM chunks WHERE id = s.chunk_id;
    IF body IS NOT NULL AND substr(body, NEW.start_offset + 1, NEW.end_offset - NEW.start_offset) <> NEW.quote THEN
      RAISE EXCEPTION 'relation evidence quote does not match source chunk';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION kh_knowledge_relation_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.relation_id, NEW.src_evidence_id, NEW.dst_evidence_id, NEW.quote, NEW.quote_hash,
      NEW.start_offset, NEW.end_offset)
     IS DISTINCT FROM
     (OLD.relation_id, OLD.src_evidence_id, OLD.dst_evidence_id, OLD.quote, OLD.quote_hash,
      OLD.start_offset, OLD.end_offset) THEN
    RAISE EXCEPTION 'knowledge relation evidence identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
