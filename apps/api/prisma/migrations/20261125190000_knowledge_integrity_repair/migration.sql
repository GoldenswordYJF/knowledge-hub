UPDATE pages p
   SET indexed_revision = NULL, indexed_content_hash = NULL
 WHERE p.indexed_revision = p.revision
   AND p.content->>'schema' IS DISTINCT FROM 'file-v1'
   AND trim(coalesce(p.content->>'markdown', '')) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version
   );

INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
SELECT p.id, p.space_id, p.revision, p.index_version,
       encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex'),
       'index_failed', 0, NULL, now()
  FROM pages p
 WHERE p.indexed_revision IS DISTINCT FROM p.revision
ON CONFLICT (page_id) DO NOTHING;

DO $$
DECLARE
  rec record;
  target uuid;
  kept timestamptz;
BEGIN
  FOR rec IN
    SELECT nr.node_id, nr.run_id, nr.reviewed_at
      FROM knowledge_node_reviews nr
     WHERE NOT EXISTS (
       SELECT 1 FROM knowledge_evidence e WHERE e.node_id = nr.node_id AND e.run_id = nr.run_id
     )
  LOOP
    SELECT COALESCE(
      (SELECT r.id FROM knowledge_evidence e JOIN knowledge_graph_runs r ON r.id = e.run_id
        WHERE e.node_id = rec.node_id
        ORDER BY CASE WHEN r.id = p.active_run_id THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC LIMIT 1),
      n.created_in_run_id
    ) INTO target
      FROM knowledge_nodes n
      LEFT JOIN knowledge_graph_publications p ON p.space_id = n.space_id
     WHERE n.id = rec.node_id;

    IF target IS NULL THEN
      DELETE FROM knowledge_node_reviews WHERE node_id = rec.node_id AND run_id = rec.run_id;
      CONTINUE;
    END IF;

    SELECT reviewed_at INTO kept FROM knowledge_node_reviews WHERE node_id = rec.node_id AND run_id = target;
    IF FOUND THEN
      IF COALESCE(kept, '-infinity'::timestamptz) >= COALESCE(rec.reviewed_at, '-infinity'::timestamptz) THEN
        DELETE FROM knowledge_node_reviews WHERE node_id = rec.node_id AND run_id = rec.run_id;
      ELSE
        DELETE FROM knowledge_node_reviews WHERE node_id = rec.node_id AND run_id = target;
        UPDATE knowledge_node_reviews SET run_id = target WHERE node_id = rec.node_id AND run_id = rec.run_id;
      END IF;
    ELSE
      UPDATE knowledge_node_reviews SET run_id = target WHERE node_id = rec.node_id AND run_id = rec.run_id;
    END IF;
  END LOOP;

  FOR rec IN
    SELECT rr.relation_key, rr.run_id, rr.reviewed_at
      FROM knowledge_relation_reviews rr
     WHERE NOT EXISTS (
       SELECT 1 FROM knowledge_relations r JOIN knowledge_relation_evidence re ON re.relation_id = r.id
        WHERE r.relation_key = rr.relation_key AND r.run_id = rr.run_id
     )
  LOOP
    SELECT gr.id INTO target
      FROM knowledge_relations r
      JOIN knowledge_graph_runs gr ON gr.id = r.run_id
      LEFT JOIN knowledge_graph_publications p ON p.space_id = r.space_id
     WHERE r.relation_key = rec.relation_key
       AND EXISTS (SELECT 1 FROM knowledge_relation_evidence re WHERE re.relation_id = r.id)
     ORDER BY CASE WHEN r.id = p.active_run_id THEN 0 ELSE 1 END, gr.created_at DESC, gr.id DESC
     LIMIT 1;

    IF target IS NULL THEN
      DELETE FROM knowledge_relation_reviews WHERE relation_key = rec.relation_key AND run_id = rec.run_id;
      CONTINUE;
    END IF;

    SELECT reviewed_at INTO kept FROM knowledge_relation_reviews WHERE relation_key = rec.relation_key AND run_id = target;
    IF FOUND THEN
      IF COALESCE(kept, '-infinity'::timestamptz) >= COALESCE(rec.reviewed_at, '-infinity'::timestamptz) THEN
        DELETE FROM knowledge_relation_reviews WHERE relation_key = rec.relation_key AND run_id = rec.run_id;
      ELSE
        DELETE FROM knowledge_relation_reviews WHERE relation_key = rec.relation_key AND run_id = target;
        UPDATE knowledge_relation_reviews SET run_id = target WHERE relation_key = rec.relation_key AND run_id = rec.run_id;
      END IF;
    ELSE
      UPDATE knowledge_relation_reviews SET run_id = target WHERE relation_key = rec.relation_key AND run_id = rec.run_id;
    END IF;
  END LOOP;
END;
$$;
