DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM knowledge_nodes WHERE created_in_run_id IS NULL)
     OR EXISTS (SELECT 1 FROM knowledge_node_aliases WHERE created_in_run_id IS NULL) THEN
    RAISE EXCEPTION 'nullable knowledge lineage references must be repaired before rollback';
  END IF;
END
$$;

ALTER TABLE knowledge_graph_runs
  DROP CONSTRAINT knowledge_graph_runs_base_run_id_fkey,
  ADD CONSTRAINT knowledge_graph_runs_base_run_id_fkey
    FOREIGN KEY (base_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT;

ALTER TABLE knowledge_graph_publications
  DROP CONSTRAINT knowledge_graph_publications_active_run_id_fkey,
  ADD CONSTRAINT knowledge_graph_publications_active_run_id_fkey
    FOREIGN KEY (active_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT;

ALTER TABLE knowledge_nodes
  ALTER COLUMN created_in_run_id SET NOT NULL,
  DROP CONSTRAINT knowledge_nodes_created_in_run_id_fkey,
  ADD CONSTRAINT knowledge_nodes_created_in_run_id_fkey
    FOREIGN KEY (created_in_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT;

ALTER TABLE knowledge_node_aliases
  ALTER COLUMN created_in_run_id SET NOT NULL,
  DROP CONSTRAINT knowledge_node_aliases_created_in_run_id_fkey,
  ADD CONSTRAINT knowledge_node_aliases_created_in_run_id_fkey
    FOREIGN KEY (created_in_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE RESTRICT;
