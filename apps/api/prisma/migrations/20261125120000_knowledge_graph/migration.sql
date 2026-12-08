ALTER TABLE spaces ADD COLUMN graph_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN indexed_revision integer;
ALTER TABLE pages ADD COLUMN indexed_content_hash char(64);
UPDATE pages p SET indexed_revision = p.revision,
                   indexed_content_hash = encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex')
 WHERE p.indexed_revision IS NULL
   AND EXISTS (SELECT 1 FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version);
ALTER TABLE model_routes DROP CONSTRAINT model_routes_purpose_check;
ALTER TABLE model_routes ADD CONSTRAINT model_routes_purpose_check CHECK (purpose IN ('chat','assist','embedding','rerank','organize','knowledge_extract'));

CREATE TABLE knowledge_graph_runs (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  base_run_id uuid REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'queued',
  trigger text NOT NULL DEFAULT 'manual',
  base_generation bigint NOT NULL,
  lease_token uuid,
  lease_until timestamptz(6),
  heartbeat_at timestamptz(6),
  extractor_version text NOT NULL,
  model_provider_id uuid,
  model_name text,
  prompt_version text NOT NULL,
  schema_version text NOT NULL,
  stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  started_at timestamptz(6),
  finished_at timestamptz(6),
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_graph_runs_status_check CHECK (status IN ('queued','running','published','failed','superseded')),
  CONSTRAINT knowledge_graph_runs_trigger_check CHECK (trigger IN ('manual','index','restore'))
);
CREATE UNIQUE INDEX knowledge_graph_runs_one_running_idx ON knowledge_graph_runs(space_id) WHERE status = 'running';
CREATE INDEX knowledge_graph_runs_space_status_idx ON knowledge_graph_runs(space_id, status, created_at);

CREATE TABLE knowledge_graph_publications (
  space_id uuid PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE,
  active_run_id uuid UNIQUE REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT,
  updated_at timestamptz(6) NOT NULL DEFAULT now()
);

CREATE TABLE knowledge_nodes (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  type text NOT NULL,
  name text NOT NULL,
  normalized_name text NOT NULL,
  sense text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  created_in_run_id uuid NOT NULL REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT,
  embedding vector(1024),
  embed_model text,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_nodes_type_check CHECK (type IN ('concept','entity','method','component','parameter','conclusion')),
  CONSTRAINT knowledge_nodes_name_check CHECK (length(btrim(name)) > 0),
  CONSTRAINT knowledge_nodes_unique_key UNIQUE (space_id, type, normalized_name, sense)
);
CREATE INDEX knowledge_nodes_space_type_name_idx ON knowledge_nodes(space_id, type, normalized_name);

CREATE TABLE knowledge_node_aliases (
  id uuid PRIMARY KEY,
  node_id uuid NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
  alias text NOT NULL,
  normalized_alias text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_in_run_id uuid NOT NULL REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_node_aliases_status_check CHECK (status IN ('active','pending','rejected')),
  CONSTRAINT knowledge_node_aliases_unique_key UNIQUE (node_id, normalized_alias)
);
CREATE INDEX knowledge_node_aliases_normalized_idx ON knowledge_node_aliases(normalized_alias);

CREATE TABLE knowledge_node_reviews (
  node_id uuid PRIMARY KEY REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending',
  reviewed_by uuid,
  reviewed_at timestamptz(6),
  note text,
  CONSTRAINT knowledge_node_reviews_status_check CHECK (status IN ('pending','confirmed','rejected'))
);

CREATE TABLE knowledge_evidence (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  chunk_id uuid REFERENCES chunks(id) ON DELETE SET NULL,
  page_revision integer NOT NULL,
  index_version integer NOT NULL,
  content_hash char(64) NOT NULL,
  quote text NOT NULL,
  quote_hash char(64) NOT NULL,
  start_offset integer NOT NULL,
  end_offset integer NOT NULL,
  anchor jsonb NOT NULL DEFAULT '{}'::jsonb,
  confidence double precision NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_evidence_span_check CHECK (start_offset >= 0 AND end_offset > start_offset),
  CONSTRAINT knowledge_evidence_confidence_check CHECK (confidence >= 0 AND confidence <= 1),
  CONSTRAINT knowledge_evidence_hash_check CHECK (length(content_hash) = 64 AND length(quote_hash) = 64),
  CONSTRAINT knowledge_evidence_unique_key UNIQUE (run_id, node_id, page_id, quote_hash, start_offset)
);
CREATE INDEX knowledge_evidence_node_page_idx ON knowledge_evidence(run_id, node_id, page_id, id);
CREATE INDEX knowledge_evidence_page_version_idx ON knowledge_evidence(page_id, index_version);
CREATE INDEX knowledge_evidence_run_page_idx ON knowledge_evidence(run_id, page_id);

CREATE TABLE knowledge_relations (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  src_node_id uuid NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
  dst_node_id uuid NOT NULL REFERENCES knowledge_nodes(id) ON DELETE CASCADE,
  type text NOT NULL,
  relation_key char(64) NOT NULL,
  confidence double precision NOT NULL,
  value text,
  unit text,
  condition text,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_relations_type_check CHECK (type IN ('is_a','part_of','depends_on','implements','uses','produces','has_parameter','constrains','causes','contrasts_with','applies_to')),
  CONSTRAINT knowledge_relations_endpoint_check CHECK (src_node_id <> dst_node_id),
  CONSTRAINT knowledge_relations_confidence_check CHECK (confidence >= 0 AND confidence <= 1),
  CONSTRAINT knowledge_relations_unique_key UNIQUE (run_id, relation_key)
);
CREATE INDEX knowledge_relations_rank_idx ON knowledge_relations(run_id, confidence DESC, id);
CREATE INDEX knowledge_relations_src_idx ON knowledge_relations(run_id, src_node_id);
CREATE INDEX knowledge_relations_dst_idx ON knowledge_relations(run_id, dst_node_id);

CREATE TABLE knowledge_relation_evidence (
  id uuid PRIMARY KEY,
  relation_id uuid NOT NULL REFERENCES knowledge_relations(id) ON DELETE CASCADE,
  src_evidence_id uuid NOT NULL REFERENCES knowledge_evidence(id) ON DELETE CASCADE,
  dst_evidence_id uuid NOT NULL REFERENCES knowledge_evidence(id) ON DELETE CASCADE,
  CONSTRAINT knowledge_relation_evidence_unique_key UNIQUE (relation_id, src_evidence_id, dst_evidence_id)
);
CREATE INDEX knowledge_relation_evidence_relation_idx ON knowledge_relation_evidence(relation_id);
CREATE INDEX knowledge_relation_evidence_src_idx ON knowledge_relation_evidence(src_evidence_id);
CREATE INDEX knowledge_relation_evidence_dst_idx ON knowledge_relation_evidence(dst_evidence_id);

CREATE TABLE knowledge_relation_reviews (
  relation_key char(64) PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending',
  reviewed_by uuid,
  reviewed_at timestamptz(6),
  note text,
  CONSTRAINT knowledge_relation_reviews_status_check CHECK (status IN ('pending','confirmed','rejected'))
);

CREATE TABLE knowledge_run_pages (
  run_id uuid NOT NULL REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE,
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  page_revision integer NOT NULL,
  index_version integer NOT NULL,
  content_hash char(64) NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  selected_chunks integer NOT NULL DEFAULT 0,
  token_budget integer NOT NULL DEFAULT 0,
  error_message text,
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT knowledge_run_pages_status_check CHECK (status IN ('pending','extracting','extracted','skipped','removed','failed')),
  CONSTRAINT knowledge_run_pages_unique_key PRIMARY KEY (run_id, page_id)
);
CREATE INDEX knowledge_run_pages_status_idx ON knowledge_run_pages(run_id, status, page_id);

CREATE TABLE knowledge_dirty_pages (
  page_id uuid PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  page_revision integer NOT NULL,
  index_version integer NOT NULL,
  content_hash char(64) NOT NULL,
  reason text NOT NULL,
  dirty_at timestamptz(6) NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_dirty_pages_space_idx ON knowledge_dirty_pages(space_id, dirty_at, page_id);

CREATE OR REPLACE FUNCTION kh_knowledge_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.run_id, NEW.node_id, NEW.page_id, NEW.chunk_id, NEW.page_revision, NEW.index_version,
      NEW.content_hash, NEW.quote, NEW.quote_hash, NEW.start_offset, NEW.end_offset)
     IS DISTINCT FROM
     (OLD.run_id, OLD.node_id, OLD.page_id, OLD.chunk_id, OLD.page_revision, OLD.index_version,
      OLD.content_hash, OLD.quote, OLD.quote_hash, OLD.start_offset, OLD.end_offset) THEN
    RAISE EXCEPTION 'knowledge evidence identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER knowledge_evidence_immutable_trg BEFORE UPDATE ON knowledge_evidence
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_evidence_immutable();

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
CREATE TRIGGER knowledge_relation_evidence_check_trg BEFORE INSERT OR UPDATE ON knowledge_relation_evidence
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_relation_evidence_check();

CREATE OR REPLACE FUNCTION kh_knowledge_relation_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.relation_id, NEW.src_evidence_id, NEW.dst_evidence_id)
     IS DISTINCT FROM (OLD.relation_id, OLD.src_evidence_id, OLD.dst_evidence_id) THEN
    RAISE EXCEPTION 'knowledge relation evidence identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER knowledge_relation_evidence_immutable_trg BEFORE UPDATE ON knowledge_relation_evidence
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_relation_evidence_immutable();

CREATE OR REPLACE FUNCTION kh_knowledge_scope_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'knowledge_evidence' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_graph_runs r JOIN pages p ON p.id = NEW.page_id
                   WHERE r.id = NEW.run_id AND r.space_id = p.space_id)
       OR NOT EXISTS (SELECT 1 FROM knowledge_nodes n WHERE n.id = NEW.node_id AND n.space_id = (SELECT space_id FROM pages WHERE id = NEW.page_id)) THEN
      RAISE EXCEPTION 'knowledge evidence scope mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_relations' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_nodes WHERE id = NEW.src_node_id AND space_id = NEW.space_id)
       OR NOT EXISTS (SELECT 1 FROM knowledge_nodes WHERE id = NEW.dst_node_id AND space_id = NEW.space_id) THEN
      RAISE EXCEPTION 'knowledge relation scope mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_run_pages' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_graph_runs r JOIN pages p ON p.id = NEW.page_id
                   WHERE r.id = NEW.run_id AND r.space_id = p.space_id) THEN
      RAISE EXCEPTION 'knowledge run page scope mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_dirty_pages' THEN
    IF NOT EXISTS (SELECT 1 FROM pages WHERE id = NEW.page_id AND space_id = NEW.space_id) THEN
      RAISE EXCEPTION 'knowledge dirty page scope mismatch';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER knowledge_evidence_scope_trg BEFORE INSERT OR UPDATE ON knowledge_evidence
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_scope_check();
CREATE TRIGGER knowledge_relations_scope_trg BEFORE INSERT OR UPDATE ON knowledge_relations
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_scope_check();
CREATE TRIGGER knowledge_run_pages_scope_trg BEFORE INSERT OR UPDATE ON knowledge_run_pages
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_scope_check();
CREATE TRIGGER knowledge_dirty_pages_scope_trg BEFORE INSERT OR UPDATE ON knowledge_dirty_pages
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_scope_check();

CREATE OR REPLACE FUNCTION kh_knowledge_publication_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM knowledge_graph_runs WHERE id = NEW.active_run_id AND space_id = NEW.space_id AND status = 'published'
  ) THEN RAISE EXCEPTION 'active knowledge run must be published in the same space'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER knowledge_publication_check_trg BEFORE INSERT OR UPDATE ON knowledge_graph_publications
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_publication_check();
