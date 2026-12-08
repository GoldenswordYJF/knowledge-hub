ALTER TABLE knowledge_nodes DROP CONSTRAINT knowledge_nodes_unique_key;
ALTER TABLE knowledge_nodes ADD CONSTRAINT knowledge_nodes_unique_key UNIQUE (space_id, type, normalized_name, sense);
