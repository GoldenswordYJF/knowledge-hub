#!/usr/bin/env bash
# 等脏表彻底清空（话题补抽收敛判定）：只读。
set -uo pipefail
for i in $(seq 1 "${1:-20}"); do
  n=$(docker exec kh-pg psql -U kh -d kh -At -c 'SELECT count(*) FROM kg_topic_dirty_pages')
  echo "clean $i dirty=$n"
  [ "$n" = "0" ] && { echo "TOPIC_QUEUE_EMPTY"; exit 0; }
  sleep 25
done
echo "TOPIC_QUEUE_NOT_EMPTY dirty=$n"; exit 2
