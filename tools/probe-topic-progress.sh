#!/usr/bin/env bash
# 话题补抽进度快照：覆盖页数、脏行存量、停手行、边数，以及 worker 侧成功/失败批次计数。
# 只读，不改任何数据。
set -uo pipefail
cd "$(dirname "$0")/.."
LOG="${KH_WORKER_LOG:-/tmp/kh-worker.log}"

docker exec kh-pg psql -U kh -d kh -At -c "
SELECT 'live_pages='   || count(*) FROM pages WHERE deleted_at IS NULL AND index_version IS NOT NULL
UNION ALL SELECT 'covered='    || count(DISTINCT page_id) FROM kg_topic_docs
UNION ALL SELECT 'topics='     || count(*) FROM kg_topics
UNION ALL SELECT 'edges='      || count(*) FROM kg_topic_edges
UNION ALL SELECT 'dirty='      || count(*) FROM kg_topic_dirty_pages
UNION ALL SELECT 'parked='     || count(*) FROM kg_topic_dirty_pages WHERE attempts >= 3
UNION ALL SELECT 'inflight='   || count(*) FROM kg_topic_dirty_pages WHERE next_attempt_at > now()
"

if [ -r "$LOG" ]; then
  printf 'batches_ok=%s\n' "$(grep -c '话题批次完成' "$LOG")"
  printf 'batches_fail=%s\n' "$(grep -c '话题抽取失败' "$LOG")"
  grep '话题批次完成' "$LOG" | tail -2
else
  printf 'worker 日志不可读：%s\n' "$LOG"
fi
