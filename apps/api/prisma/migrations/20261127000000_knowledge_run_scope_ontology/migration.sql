BEGIN;
CREATE TABLE knowledge_ontologies (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  version integer NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  types jsonb NOT NULL,
  relation_types jsonb NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  published_at timestamptz(6),
  CONSTRAINT knowledge_ontologies_status_check CHECK (status IN ('draft','published','archived')),
  CONSTRAINT knowledge_ontologies_version_check CHECK (version > 0),
  CONSTRAINT knowledge_ontologies_types_check CHECK (jsonb_typeof(types) = 'array'),
  CONSTRAINT knowledge_ontologies_relation_types_check CHECK (jsonb_typeof(relation_types) = 'array'),
  CONSTRAINT knowledge_ontologies_unique_key UNIQUE (space_id, version)
);
CREATE INDEX knowledge_ontologies_space_status_idx ON knowledge_ontologies(space_id, status, version DESC);
CREATE UNIQUE INDEX knowledge_ontologies_one_published_idx ON knowledge_ontologies(space_id) WHERE status = 'published';
CREATE UNIQUE INDEX knowledge_ontologies_one_draft_idx ON knowledge_ontologies(space_id) WHERE status = 'draft';

INSERT INTO knowledge_ontologies (id, space_id, version, status, types, relation_types, published_at)
SELECT gen_random_uuid(), s.id, 1, 'published',
  jsonb_build_array(
    jsonb_build_object('key','concept','label','概念','description','抽象概念、标准、总线或协议','color','#8b7cf6'),
    jsonb_build_object('key','entity','label','实体','description','具体型号或命名对象','color','#38bdf8'),
    jsonb_build_object('key','method','label','方法','description','操作方法或技术方法','color','#2dd4bf'),
    jsonb_build_object('key','component','label','组件','description','系统组成部分','color','#fb923c'),
    jsonb_build_object('key','parameter','label','参数','description','具名指标或具体取值','color','#facc15'),
    jsonb_build_object('key','conclusion','label','结论','description','有证据支持的明确结论','color','#f472b6')
  ),
  jsonb_build_array(
    jsonb_build_object('key','is_a','label','属于','description','类型或分类关系','color','#a78bfa','directed',true),
    jsonb_build_object('key','part_of','label','组成','description','组成或包含关系','color','#60a5fa','directed',true),
    jsonb_build_object('key','depends_on','label','依赖','description','依赖关系','color','#fbbf24','directed',true),
    jsonb_build_object('key','implements','label','实现','description','实现关系','color','#34d399','directed',true),
    jsonb_build_object('key','uses','label','使用','description','使用关系','color','#22d3ee','directed',true),
    jsonb_build_object('key','produces','label','产生','description','产出关系','color','#fb923c','directed',true),
    jsonb_build_object('key','has_parameter','label','具有参数','description','参数关系','color','#fde047','directed',true),
    jsonb_build_object('key','constrains','label','约束','description','约束关系','color','#f87171','directed',true),
    jsonb_build_object('key','causes','label','导致','description','因果关系','color','#e879f9','directed',true),
    jsonb_build_object('key','contrasts_with','label','对比','description','对比关系','color','#94a3b8','directed',false),
    jsonb_build_object('key','applies_to','label','适用于','description','适用关系','color','#4ade80','directed',true)
  ), now()
FROM spaces s;

ALTER TABLE knowledge_graph_publications ADD COLUMN active_ontology_id uuid;
UPDATE knowledge_graph_publications p SET active_ontology_id = o.id
  FROM knowledge_ontologies o WHERE o.space_id = p.space_id AND o.status = 'published';
ALTER TABLE knowledge_graph_publications ALTER COLUMN active_ontology_id SET NOT NULL;
ALTER TABLE knowledge_graph_publications ADD CONSTRAINT knowledge_graph_publications_active_ontology_fk
  FOREIGN KEY (active_ontology_id) REFERENCES knowledge_ontologies(id) ON DELETE RESTRICT;

ALTER TABLE knowledge_graph_runs ADD COLUMN ontology_id uuid;
UPDATE knowledge_graph_runs r SET ontology_id = o.id
  FROM knowledge_ontologies o WHERE o.space_id = r.space_id AND o.status = 'published';
ALTER TABLE knowledge_graph_runs ALTER COLUMN ontology_id SET NOT NULL;
ALTER TABLE knowledge_graph_runs ADD CONSTRAINT knowledge_graph_runs_ontology_fk
  FOREIGN KEY (ontology_id) REFERENCES knowledge_ontologies(id) ON DELETE RESTRICT;

ALTER TABLE knowledge_nodes DROP CONSTRAINT knowledge_nodes_unique_key;
ALTER TABLE knowledge_nodes DROP CONSTRAINT knowledge_nodes_type_check;
ALTER TABLE knowledge_relations DROP CONSTRAINT knowledge_relations_type_check;
ALTER TABLE knowledge_nodes ADD COLUMN run_id uuid;

CREATE TEMP TABLE kh_s1_node_pairs ON COMMIT DROP AS
SELECT n.id AS node_id, r.id AS run_id
  FROM knowledge_nodes n
  JOIN knowledge_graph_runs r ON r.space_id = n.space_id
  JOIN knowledge_graph_publications p ON p.space_id = n.space_id AND p.active_run_id = r.id
UNION
SELECT e.node_id, e.run_id FROM knowledge_evidence e
UNION
SELECT nr.node_id, nr.run_id FROM knowledge_node_reviews nr
UNION
SELECT r.src_node_id, r.run_id FROM knowledge_relations r
UNION
SELECT r.dst_node_id, r.run_id FROM knowledge_relations r
UNION
SELECT n.id, n.created_in_run_id FROM knowledge_nodes n WHERE n.created_in_run_id IS NOT NULL;

CREATE TEMP TABLE kh_s1_node_anchor ON COMMIT DROP AS
SELECT node_id,
       COALESCE(min(run_id::text) FILTER (WHERE EXISTS (
         SELECT 1 FROM knowledge_graph_publications p WHERE p.active_run_id = kh_s1_node_pairs.run_id
       )), min(run_id::text))::uuid AS run_id
  FROM kh_s1_node_pairs
 GROUP BY node_id;

CREATE TEMP TABLE kh_s1_node_map ON COMMIT DROP AS
SELECT p.node_id AS old_id, p.run_id,
       CASE WHEN p.run_id = a.run_id THEN p.node_id ELSE gen_random_uuid() END AS new_id
  FROM kh_s1_node_pairs p JOIN kh_s1_node_anchor a ON a.node_id = p.node_id;

INSERT INTO knowledge_nodes (id, run_id, space_id, type, name, normalized_name, sense, description,
  created_in_run_id, embedding, embed_model, created_at, updated_at)
SELECT m.new_id, m.run_id, n.space_id, n.type, n.name, n.normalized_name, n.sense, n.description,
       COALESCE(n.created_in_run_id, m.run_id), n.embedding, n.embed_model, n.created_at, n.updated_at
  FROM kh_s1_node_map m JOIN knowledge_nodes n ON n.id = m.old_id
 WHERE m.new_id <> m.old_id;

UPDATE knowledge_nodes n SET run_id = a.run_id
  FROM kh_s1_node_anchor a WHERE a.node_id = n.id;

INSERT INTO knowledge_node_aliases (id, node_id, alias, normalized_alias, status, created_in_run_id, created_at)
SELECT gen_random_uuid(), m.new_id, a.alias, a.normalized_alias, a.status, m.run_id, a.created_at
  FROM kh_s1_node_map m
  JOIN knowledge_node_aliases a ON a.node_id = m.old_id
 WHERE m.new_id <> m.old_id;

ALTER TABLE knowledge_evidence DISABLE TRIGGER knowledge_evidence_immutable_trg;
UPDATE knowledge_evidence e SET node_id = m.new_id
  FROM kh_s1_node_map m WHERE m.old_id = e.node_id AND m.run_id = e.run_id;
ALTER TABLE knowledge_relations DISABLE TRIGGER knowledge_relations_scope_trg;
UPDATE knowledge_relations r SET
  src_node_id = (SELECT sm.new_id FROM kh_s1_node_map sm WHERE sm.old_id = r.src_node_id AND sm.run_id = r.run_id),
  dst_node_id = (SELECT dm.new_id FROM kh_s1_node_map dm WHERE dm.old_id = r.dst_node_id AND dm.run_id = r.run_id);
ALTER TABLE knowledge_relations ENABLE TRIGGER knowledge_relations_scope_trg;
UPDATE knowledge_node_reviews nr SET node_id = m.new_id
  FROM kh_s1_node_map m WHERE m.old_id = nr.node_id AND m.run_id = nr.run_id;
ALTER TABLE knowledge_evidence ENABLE TRIGGER knowledge_evidence_immutable_trg;

ALTER TABLE knowledge_nodes ALTER COLUMN run_id SET NOT NULL;
ALTER TABLE knowledge_nodes ADD CONSTRAINT knowledge_nodes_run_fk
  FOREIGN KEY (run_id) REFERENCES knowledge_graph_runs(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX knowledge_nodes_id_run_idx ON knowledge_nodes(id, run_id);
CREATE UNIQUE INDEX knowledge_nodes_run_identity_idx ON knowledge_nodes(run_id, space_id, type, normalized_name, sense);
CREATE INDEX knowledge_nodes_run_space_type_idx ON knowledge_nodes(run_id, space_id, type, normalized_name);

ALTER TABLE knowledge_evidence ADD CONSTRAINT knowledge_evidence_node_run_fk
  FOREIGN KEY (node_id, run_id) REFERENCES knowledge_nodes(id, run_id) ON DELETE CASCADE;
ALTER TABLE knowledge_relations ADD CONSTRAINT knowledge_relations_src_node_run_fk
  FOREIGN KEY (src_node_id, run_id) REFERENCES knowledge_nodes(id, run_id) ON DELETE CASCADE;
ALTER TABLE knowledge_relations ADD CONSTRAINT knowledge_relations_dst_node_run_fk
  FOREIGN KEY (dst_node_id, run_id) REFERENCES knowledge_nodes(id, run_id) ON DELETE CASCADE;
ALTER TABLE knowledge_node_reviews ADD CONSTRAINT knowledge_node_reviews_node_run_fk
  FOREIGN KEY (node_id, run_id) REFERENCES knowledge_nodes(id, run_id) ON DELETE CASCADE;
ALTER TABLE knowledge_relations ADD CONSTRAINT knowledge_relations_key_run_unique UNIQUE (relation_key, run_id);
ALTER TABLE knowledge_relation_reviews ADD CONSTRAINT knowledge_relation_reviews_relation_run_fk
  FOREIGN KEY (relation_key, run_id) REFERENCES knowledge_relations(relation_key, run_id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION kh_knowledge_scope_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'knowledge_nodes' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_graph_runs r WHERE r.id = NEW.run_id AND r.space_id = NEW.space_id) THEN
      RAISE EXCEPTION 'knowledge node scope mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_evidence' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_graph_runs r JOIN pages p ON p.id = NEW.page_id
                   WHERE r.id = NEW.run_id AND r.space_id = p.space_id)
       OR NOT EXISTS (SELECT 1 FROM knowledge_nodes n WHERE n.id = NEW.node_id AND n.run_id = NEW.run_id
                        AND n.space_id = (SELECT space_id FROM pages WHERE id = NEW.page_id)) THEN
      RAISE EXCEPTION 'knowledge evidence scope mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_relations' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_graph_runs r WHERE r.id = NEW.run_id AND r.space_id = NEW.space_id)
       OR NOT EXISTS (SELECT 1 FROM knowledge_nodes WHERE id = NEW.src_node_id AND run_id = NEW.run_id AND space_id = NEW.space_id)
       OR NOT EXISTS (SELECT 1 FROM knowledge_nodes WHERE id = NEW.dst_node_id AND run_id = NEW.run_id AND space_id = NEW.space_id) THEN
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
CREATE TRIGGER knowledge_nodes_scope_trg BEFORE INSERT OR UPDATE ON knowledge_nodes
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_scope_check();

CREATE OR REPLACE FUNCTION kh_knowledge_ontology_scope_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'knowledge_graph_runs' THEN
    IF (TG_OP = 'INSERT' OR NEW.ontology_id IS DISTINCT FROM OLD.ontology_id)
       AND NOT EXISTS (SELECT 1 FROM knowledge_ontologies o WHERE o.id = NEW.ontology_id
                        AND o.space_id = NEW.space_id AND o.status = 'published') THEN
      RAISE EXCEPTION 'knowledge run ontology must be published in the same space';
    END IF;
  ELSIF TG_TABLE_NAME = 'knowledge_graph_publications' THEN
    IF NOT EXISTS (SELECT 1 FROM knowledge_ontologies o WHERE o.id = NEW.active_ontology_id
                     AND o.space_id = NEW.space_id AND o.status = 'published') THEN
      RAISE EXCEPTION 'active knowledge ontology must be published in the same space';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER knowledge_graph_runs_ontology_trg BEFORE INSERT OR UPDATE ON knowledge_graph_runs
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_ontology_scope_check();
CREATE TRIGGER knowledge_graph_publications_ontology_trg BEFORE INSERT OR UPDATE ON knowledge_graph_publications
FOR EACH ROW EXECUTE FUNCTION kh_knowledge_ontology_scope_check();

CREATE OR REPLACE FUNCTION kh_create_default_knowledge_ontology() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ontology_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO knowledge_ontologies (id, space_id, version, status, types, relation_types, published_at)
  VALUES (ontology_id, NEW.id, 1, 'published',
    jsonb_build_array(
      jsonb_build_object('key','concept','label','概念','description','抽象概念、标准、总线或协议','color','#8b7cf6'),
      jsonb_build_object('key','entity','label','实体','description','具体型号或命名对象','color','#38bdf8'),
      jsonb_build_object('key','method','label','方法','description','操作方法或技术方法','color','#2dd4bf'),
      jsonb_build_object('key','component','label','组件','description','系统组成部分','color','#fb923c'),
      jsonb_build_object('key','parameter','label','参数','description','具名指标或具体取值','color','#facc15'),
      jsonb_build_object('key','conclusion','label','结论','description','有证据支持的明确结论','color','#f472b6')
    ),
    jsonb_build_array(
      jsonb_build_object('key','is_a','label','属于','description','类型或分类关系','color','#a78bfa','directed',true),
      jsonb_build_object('key','part_of','label','组成','description','组成或包含关系','color','#60a5fa','directed',true),
      jsonb_build_object('key','depends_on','label','依赖','description','依赖关系','color','#fbbf24','directed',true),
      jsonb_build_object('key','implements','label','实现','description','实现关系','color','#34d399','directed',true),
      jsonb_build_object('key','uses','label','使用','description','使用关系','color','#22d3ee','directed',true),
      jsonb_build_object('key','produces','label','产生','description','产出关系','color','#fb923c','directed',true),
      jsonb_build_object('key','has_parameter','label','具有参数','description','参数关系','color','#fde047','directed',true),
      jsonb_build_object('key','constrains','label','约束','description','约束关系','color','#f87171','directed',true),
      jsonb_build_object('key','causes','label','导致','description','因果关系','color','#e879f9','directed',true),
      jsonb_build_object('key','contrasts_with','label','对比','description','对比关系','color','#94a3b8','directed',false),
      jsonb_build_object('key','applies_to','label','适用于','description','适用关系','color','#4ade80','directed',true)
    ), now());
  RETURN NEW;
END;
$$;
CREATE TRIGGER spaces_default_knowledge_ontology_trg AFTER INSERT ON spaces
FOR EACH ROW EXECUTE FUNCTION kh_create_default_knowledge_ontology();
COMMIT;
