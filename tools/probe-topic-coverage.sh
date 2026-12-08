#!/usr/bin/env bash
# 话题层覆盖率收口判定：在册页 / 有 chunk 的实质页 / 已挂话题的页 / 漏抽的实质页。只读。
set -uo pipefail
docker exec -i kh-pg psql -U kh -d kh -At <<'SQL'
WITH live AS (
  SELECT p.id,
         (SELECT count(*) FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version) AS ch
    FROM pages p WHERE p.deleted_at IS NULL AND p.index_version IS NOT NULL
)
SELECT 'live_pages=' || count(*) FROM live
UNION ALL SELECT 'substantive=' || count(*) FILTER (WHERE ch > 0) FROM live
UNION ALL SELECT 'covered=' || count(DISTINCT t.page_id) FROM kg_topic_docs t
UNION ALL SELECT 'substantive_uncovered=' || count(*) FROM live l
   WHERE l.ch > 0 AND NOT EXISTS (SELECT 1 FROM kg_topic_docs t WHERE t.page_id = l.id)
UNION ALL SELECT 'dirty=' || count(*) FROM kg_topic_dirty_pages
UNION ALL SELECT 'topics=' || count(*) FROM kg_topics
UNION ALL SELECT 'edges=' || count(*) FROM kg_topic_edges
UNION ALL SELECT 'merge_candidates=' || count(*) FROM kg_topics WHERE merged_into IS NOT NULL AND status = 'active';
SQL
