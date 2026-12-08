#!/usr/bin/env bash
# 抽查「批次报 topics=0 但 failed=0」的页面：区分「本来就没内容/没块」（合法判空）与
# 「有正文却没抽出话题」（要人工看是停用词误杀还是模型偷懒）。只读。
set -uo pipefail
docker exec kh-pg psql -U kh -d kh -c "
SELECT p.space_id,
       count(*)                                            AS pages,
       count(*) FILTER (WHERE c.chunks IS NULL OR c.chunks = 0) AS no_chunks,
       count(*) FILTER (WHERE c.chunks > 0 AND c.chars < 400)   AS tiny_but_chunked,
       count(*) FILTER (WHERE c.chunks > 0 AND c.chars >= 400)  AS substantive
  FROM kg_topic_dirty_pages d
  JOIN pages p ON p.id = d.page_id
  LEFT JOIN LATERAL (
    SELECT count(*) AS chunks, coalesce(sum(length(t.text)), 0) AS chars
      FROM chunks t WHERE t.page_id = p.id AND t.index_version = p.index_version
  ) c ON TRUE
 WHERE NOT EXISTS (SELECT 1 FROM kg_topic_docs m WHERE m.page_id = p.id)
 GROUP BY p.space_id ORDER BY pages DESC LIMIT 12;
"
docker exec kh-pg psql -U kh -d kh -c "
SELECT p.id, left(p.title, 28) AS title, coalesce(c.chunks, 0) AS chunks, coalesce(c.chars, 0) AS chars,
       coalesce(length(p.content::text), 0) AS content_chars
  FROM pages p
  LEFT JOIN LATERAL (
    SELECT count(*) AS chunks, coalesce(sum(length(t.text)), 0) AS chars
      FROM chunks t WHERE t.page_id = p.id AND t.index_version = p.index_version
  ) c ON TRUE
 WHERE p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM kg_topic_docs m WHERE m.page_id = p.id)
 ORDER BY chars DESC LIMIT 12;
"
