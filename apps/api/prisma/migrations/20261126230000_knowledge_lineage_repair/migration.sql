UPDATE knowledge_nodes n
   SET created_in_run_id = (
     SELECT e.run_id FROM knowledge_evidence e
       JOIN knowledge_graph_runs r ON r.id = e.run_id
      WHERE e.node_id = n.id
      ORDER BY r.created_at, r.id LIMIT 1
   )
 WHERE n.created_in_run_id IS NULL
   AND EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id = n.id);

UPDATE knowledge_node_aliases a
   SET created_in_run_id = (
     SELECT e.run_id FROM knowledge_evidence e
       JOIN knowledge_graph_runs r ON r.id = e.run_id
      WHERE e.node_id = a.node_id
      ORDER BY r.created_at, r.id LIMIT 1
   )
 WHERE a.created_in_run_id IS NULL
   AND EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id = a.node_id);

DELETE FROM knowledge_node_aliases a
 WHERE a.created_in_run_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id = a.node_id);

DELETE FROM knowledge_nodes n
 WHERE n.created_in_run_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id = n.id);
