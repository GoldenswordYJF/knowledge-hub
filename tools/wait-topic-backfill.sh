#!/usr/bin/env bash
# 等全量补抽收敛：轮询脏表行数，直到只剩停手/残余行或超时。只读。
set -uo pipefail
LOG="${KH_WORKER_LOG:-/tmp/kh-worker.log}"
LIMIT="${1:-90}"
PACE="${2:-40}"
for i in $(seq 1 "$LIMIT"); do
  n=$(docker exec kh-pg psql -U kh -d kh -At -c "SELECT count(*) FROM kg_topic_dirty_pages")
  ok=$(grep -c '话题批次完成' "$LOG" 2>/dev/null)
  bad=$(grep -c '话题抽取失败' "$LOG" 2>/dev/null)
  echo "poll $i dirty=$n batches_ok=$ok batches_fail=$bad"
  [ "${n:-99}" -le 3 ] && break
  sleep "$PACE"
done
echo "BACKFILL_DRAINED dirty=$(docker exec kh-pg psql -U kh -d kh -At -c 'SELECT count(*) FROM kg_topic_dirty_pages')"
