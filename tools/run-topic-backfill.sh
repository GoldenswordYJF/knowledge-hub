#!/usr/bin/env bash
# 全量话题补抽的入口：先给「在册但从未挂脏」的页面播种，再把烧穿上限的停手行恢复成可派。
# 播种走 admin/topics/backfill，恢复走 admin/topics/extract（按空间复位 attempts）。
set -uo pipefail
cd "$(dirname "$0")/.."
source tools/probe-lib.sh
sq() { docker exec kh-pg psql -U kh -d kh -At -c "$1"; }
post() { curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" -d "$2" "$KH_BASE/$1"; }

probe_login || exit 1
echo "backfill: $(post admin/topics/backfill '{}')"

PARKED=$(sq "SELECT DISTINCT space_id FROM kg_topic_dirty_pages WHERE attempts >= 3")
for sp in $PARKED; do
  echo "reset $sp: $(post admin/topics/extract "{\"spaceId\":\"$sp\"}")"
done

sq "SELECT 'dirty='||count(*) FROM kg_topic_dirty_pages
    UNION ALL SELECT 'dispatchable='||count(*) FROM kg_topic_dirty_pages WHERE attempts < 3 AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    UNION ALL SELECT 'reason='||reason||':'||count(*) FROM kg_topic_dirty_pages GROUP BY reason
    UNION ALL SELECT 'topics='||count(*) FROM kg_topics
    UNION ALL SELECT 'edges='||count(*) FROM kg_topic_edges
    UNION ALL SELECT 'pages_covered='||count(DISTINCT page_id) FROM kg_topic_docs"
