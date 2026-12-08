#!/usr/bin/env bash
# Spike A 验证：拉起容器 → 扩展/分词/索引 → ACL/检索测试 SQL
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT="$ROOT/.verify.txt"
SPIKE="$ROOT/infra/spike"
cd "$SPIKE" || exit 1
{
  echo "== up =="
  docker compose -p kh-spike up -d pg 2>&1
  echo "== wait healthy =="
  for i in $(seq 1 30); do
    st=$(docker inspect --format '{{.State.Health.Status}}' kh-spike-pg 2>/dev/null)
    echo "health=$st"
    [ "$st" = "healthy" ] && break
    sleep 2
  done
  echo "== extensions =="
  docker compose -p kh-spike exec -T pg psql -U kh -d kh -c "SELECT extname, extversion FROM pg_extension ORDER BY extname;" 2>&1
  echo "== jieba tokenization =="
  docker compose -p kh-spike exec -T pg psql -U kh -d kh -c "SELECT to_tsvector('jiebacfg','知识库协作系统的混合检索与权限过滤');" 2>&1
  echo "== indexes =="
  docker compose -p kh-spike exec -T pg psql -U kh -d kh -c "SELECT indexname, indexdef FROM pg_indexes WHERE tablename='chunks';" 2>&1
  echo "== ACL + search tests =="
  docker compose -p kh-spike exec -T pg psql -U kh -d kh -v ON_ERROR_STOP=1 -f /tests/02-acl-search.sql 2>&1
  echo "TEST_EXIT=$?"
} > "$OUT" 2>&1