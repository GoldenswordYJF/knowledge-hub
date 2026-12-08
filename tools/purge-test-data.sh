#!/usr/bin/env bash
# 硬删测试数据：42 个「KG reliability *」探针空间（含旧「UP/Smoke Space 179…」命名）+ 探针用户。
# 真实空间（KH_KEEP_SPACES，默认「产品与研发」）与 admin 永不匹配。级联由库约束完成：
# pages→chunks/page_vectors/page_edges/page_acl/page_objects/ingestion_jobs/knowledge_*/kg_*，
# 对象存储文件不动（内容寻址，探针空间实测 objects=0）。
# 必须先删空间再删用户：spaces.owner_id / pages 的 owner 列是 NO ACTION。
# 用法：bash tools/purge-test-data.sh --dry-run | --apply（--apply 前先手动 pg_dump 备份）
set -u
cd "$(dirname "$0")/.." || exit 1
MODE="${1:-}"
case "$MODE" in
  --dry-run) : ;;
  --apply)   : ;;
  *) echo "用法: bash tools/purge-test-data.sh --dry-run|--apply"; exit 2 ;;
esac
sq() { docker exec -i kh-pg psql -U kh -d kh -q -tA -c "$1" 2>&1 | tr -d '\r'; }
die() { case "$1" in ERROR*|error*) echo "purge-test-data: $2 失败: $1"; exit 1 ;; esac; }

KEEP="${KH_KEEP_SPACES:-产品与研发}"
KEEP_SQL=$(printf "%s\n" "${KEEP//,/}" | sed "s/^/'/;s/$/'/" | paste -sd,)
SPACES=$(sq "SELECT id||'|'||name FROM spaces
  WHERE name NOT IN ($KEEP_SQL)
    AND (name LIKE 'KG reliability%' OR name ~ '^[A-Za-z0-9][A-Za-z0-9 ()-]* [0-9]{6,}\$')
  ORDER BY created_at")
die "$SPACES" "空间枚举"
USERS=$(sq "SELECT id||'|'||email FROM users
  WHERE email <> 'admin@kh.local'
    AND (email LIKE '%@kg.local' OR email LIKE '%@probe.kh.local' OR email ~ '^x[0-9]{6,}@kh[.]local\$')
  ORDER BY created_at")
die "$USERS" "用户枚举"

ns=$(printf '%s\n' "$SPACES" | grep -c .)
nu=$(printf '%s\n' "$USERS" | grep -c .)
echo "命中空间 $ns 个、用户 $nu 个"
printf '%s\n' "$SPACES" | sed 's/^/  space /'
printf '%s\n' "$USERS" | sed 's/^/  user  /'
if [ "$MODE" = "--dry-run" ]; then exit 0; fi
[ "$ns" = "0" ] && [ "$nu" = "0" ] && { echo "purge-test-data: 无测试数据"; exit 0; }

sp_ids=$(printf '%s\n' "$SPACES" | cut -d'|' -f1 | sed "s/^/'/;s/$/'/" | paste -sd,)
us_ids=$(printf '%s\n' "$USERS" | cut -d'|' -f1 | sed "s/^/'/;s/$/'/" | paste -sd,)

# pages.parent_id 是 RESTRICT：先解开链，否则级联被外键卡住。
out=$(sq "DELETE FROM spaces WHERE id IN ($sp_ids)")
die "$out" "删空间"
out=$(sq "DELETE FROM users WHERE id IN ($us_ids)")
die "$out" "删用户"

echo "剩余：空间 $(sq 'SELECT count(*) FROM spaces')、活页 $(sq 'SELECT count(*) FROM pages WHERE deleted_at IS NULL')、用户 $(sq 'SELECT count(*) FROM users')、chunks $(sq 'SELECT count(*) FROM chunks')、话题 $(sq 'SELECT count(*) FROM kg_topics')、话题边 $(sq 'SELECT count(*) FROM kg_topic_edges')、知识节点 $(sq 'SELECT count(*) FROM knowledge_nodes')、图谱 run $(sq 'SELECT count(*) FROM knowledge_graph_runs')、脏行 $(sq 'SELECT count(*) FROM kg_topic_dirty_pages')"
echo "orphan 检查：脏行无页 $(sq 'SELECT count(*) FROM kg_topic_dirty_pages d WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id=d.page_id)')、chunk 无页 $(sq 'SELECT count(*) FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id=c.page_id)')、话题无空间 $(sq 'SELECT count(*) FROM kg_topics t WHERE NOT EXISTS (SELECT 1 FROM spaces s WHERE s.id=t.space_id)')"
