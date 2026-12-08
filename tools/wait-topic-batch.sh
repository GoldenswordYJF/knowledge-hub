#!/usr/bin/env bash
# 等当前在途批次收尾：脏行数 <=1（只剩停手行）或出现新的「话题批次完成」即返回。
set -uo pipefail
cd "$(dirname "$0")/.."
LOG="${KH_WORKER_LOG:-/tmp/kh-worker.log}"
base=$(grep -c '话题批次完成' "$LOG" 2>/dev/null || echo 0)
for i in $(seq 1 "${1:-40}"); do
  n=$(docker exec kh-pg psql -U kh -d kh -At -c 'SELECT count(*) FROM kg_topic_dirty_pages')
  k=$(grep -c '话题批次完成' "$LOG" 2>/dev/null || echo 0)
  echo "wait $i dirty=$n batches_ok=$k"
  [ "$n" -le 1 ] && { echo "BATCH_SETTLED low_dirty"; exit 0; }
  [ "$k" -gt "$base" ] && { echo "BATCH_SETTLED new_completion"; exit 0; }
  sleep 25
done
echo "BATCH_SETTLED timeout"; exit 2
