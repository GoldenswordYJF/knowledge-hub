ALTER TABLE knowledge_graph_runs
  DROP CONSTRAINT knowledge_graph_runs_base_run_id_fkey,
  ADD CONSTRAINT knowledge_graph_runs_base_run_id_fkey
    FOREIGN KEY (base_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE SET NULL;

ALTER TABLE knowledge_graph_publications
  DROP CONSTRAINT knowledge_graph_publications_active_run_id_fkey,
  ADD CONSTRAINT knowledge_graph_publications_active_run_id_fkey
    FOREIGN KEY (active_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE SET NULL;

ALTER TABLE knowledge_nodes
  ALTER COLUMN created_in_run_id DROP NOT NULL,
  DROP CONSTRAINT knowledge_nodes_created_in_run_id_fkey,
  ADD CONSTRAINT knowledge_nodes_created_in_run_id_fkey
    FOREIGN KEY (created_in_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE SET NULL;

ALTER TABLE knowledge_node_aliases
  ALTER COLUMN created_in_run_id DROP NOT NULL,
  DROP CONSTRAINT knowledge_node_aliases_created_in_run_id_fkey,
  ADD CONSTRAINT knowledge_node_aliases_created_in_run_id_fkey
    FOREIGN KEY (created_in_run_id) REFERENCES knowledge_graph_runs(id) ON DELETE SET NULL;
