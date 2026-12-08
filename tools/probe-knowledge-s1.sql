WITH checks(name, failures) AS (
  SELECT 'node_run_scope', count(*) FROM knowledge_nodes n LEFT JOIN knowledge_graph_runs r ON r.id=n.run_id AND r.space_id=n.space_id WHERE r.id IS NULL
  UNION ALL
  SELECT 'evidence_node_run', count(*) FROM knowledge_evidence e LEFT JOIN knowledge_nodes n ON n.id=e.node_id AND n.run_id=e.run_id AND n.space_id=(SELECT space_id FROM pages p WHERE p.id=e.page_id) WHERE n.id IS NULL
  UNION ALL
  SELECT 'relation_src_run', count(*) FROM knowledge_relations r LEFT JOIN knowledge_nodes n ON n.id=r.src_node_id AND n.run_id=r.run_id AND n.space_id=r.space_id WHERE n.id IS NULL
  UNION ALL
  SELECT 'relation_dst_run', count(*) FROM knowledge_relations r LEFT JOIN knowledge_nodes n ON n.id=r.dst_node_id AND n.run_id=r.run_id AND n.space_id=r.space_id WHERE n.id IS NULL
  UNION ALL
  SELECT 'relation_evidence_src', count(*) FROM knowledge_relation_evidence re LEFT JOIN knowledge_relations r ON r.id=re.relation_id LEFT JOIN knowledge_evidence e ON e.id=re.src_evidence_id AND e.run_id=r.run_id AND e.node_id=r.src_node_id WHERE e.id IS NULL
  UNION ALL
  SELECT 'relation_evidence_dst', count(*) FROM knowledge_relation_evidence re LEFT JOIN knowledge_relations r ON r.id=re.relation_id LEFT JOIN knowledge_evidence e ON e.id=re.dst_evidence_id AND e.run_id=r.run_id AND e.node_id=r.dst_node_id WHERE e.id IS NULL
  UNION ALL
  SELECT 'node_review_run', count(*) FROM knowledge_node_reviews nr LEFT JOIN knowledge_nodes n ON n.id=nr.node_id AND n.run_id=nr.run_id WHERE n.id IS NULL
  UNION ALL
  SELECT 'relation_review_run', count(*) FROM knowledge_relation_reviews rr LEFT JOIN knowledge_relations r ON r.relation_key=rr.relation_key AND r.run_id=rr.run_id WHERE r.id IS NULL
  UNION ALL
  SELECT 'run_ontology_scope', count(*) FROM knowledge_graph_runs r LEFT JOIN knowledge_ontologies o ON o.id=r.ontology_id AND o.space_id=r.space_id WHERE o.id IS NULL
  UNION ALL
  SELECT 'publication_run', count(*) FROM knowledge_graph_publications p LEFT JOIN knowledge_graph_runs r ON r.id=p.active_run_id AND r.space_id=p.space_id AND r.status='published' WHERE p.active_run_id IS NOT NULL AND r.id IS NULL
  UNION ALL
  SELECT 'publication_ontology', count(*) FROM knowledge_graph_publications p LEFT JOIN knowledge_ontologies o ON o.id=p.active_ontology_id AND o.space_id=p.space_id AND o.status='published' WHERE o.id IS NULL
  UNION ALL
  SELECT 'space_default_ontology', count(*) FROM spaces s WHERE NOT EXISTS (SELECT 1 FROM knowledge_ontologies o WHERE o.space_id=s.id)
)
SELECT name || '|' || failures FROM checks ORDER BY name;
