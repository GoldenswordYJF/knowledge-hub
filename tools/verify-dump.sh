#!/usr/bin/env bash
# 备份可用性验证（只读于现网库）：把 dump 恢复到一次性库 kh_purge_check，数关键表后删除该库。
# 用法：bash tools/verify-dump.sh <dump 在容器内的路径>
set -eu
cd "$(dirname "$0")/.." || exit 1
DUMP="${1:-/tmp/v.dump}"
sq() { docker exec kh-pg psql -U kh -d kh -q -tA -c "$1" 2>&1 | tr -d '\r'; }
sq "DROP DATABASE IF EXISTS kh_purge_check" >/dev/null
sq "CREATE DATABASE kh_purge_check OWNER kh" >/dev/null
docker exec kh-pg pg_restore -U kh -d kh_purge_check --no-owner "$DUMP" >/dev/null 2>&1
q() { docker exec kh-pg psql -U kh -d kh_purge_check -q -tA -c "$1" 2>&1 | tr -d '\r'; }
printf 'restored spaces=%s pages_live=%s chunks=%s topics=%s edges=%s nodes=%s users=%s\n' \
  "$(q 'SELECT count(*) FROM spaces')" "$(q 'SELECT count(*) FROM pages WHERE deleted_at IS NULL')" \
  "$(q 'SELECT count(*) FROM chunks')" "$(q 'SELECT count(*) FROM kg_topics')" \
  "$(q 'SELECT count(*) FROM kg_topic_edges')" "$(q 'SELECT count(*) FROM knowledge_nodes')" \
  "$(q 'SELECT count(*) FROM users')"
sq "DROP DATABASE kh_purge_check" >/dev/null
echo "VERIFY_DUMP_OK（临时库已删，现网库未动）"
