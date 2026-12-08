#!/usr/bin/env bash
# 清理探针/冒烟套件遗留的测试空间：名称形如「UP 1795431193127204」「Smoke Space 179…」（ASCII 名 + 末尾长数字）。
# 真实空间（如「产品与研发」）不匹配该形状；KH_KEEP_SPACES 再兜一层（逗号分隔）。
# 级联由库约束完成：pages→chunks/page_vectors/page_edges/page_acl/page_objects/ingestion_jobs，
# chat_sessions/message_citations 置空。对象存储文件不动（内容寻址，可能被真实页共用）。
# 用法：bash tools/purge-probe-spaces.sh [--dry-run]
set -u
cd "$(dirname "$0")" || exit 1
DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1
KEEP="${KH_KEEP_SPACES:-产品与研发}"
KEEP_SQL=$(printf "%s\n" "${KEEP//,/}" | sed "s/^/'/;s/$/'/" | paste -sd,)
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>&1 | tr -d '\r'; }

LIST=$(sq "SELECT id||'|'||name FROM spaces
  WHERE name ~ '^[A-Za-z0-9][A-Za-z0-9 ()-]* [0-9]{6,}\$'
    AND name NOT IN ($KEEP_SQL) ORDER BY created_at")
case "$LIST" in
  ERROR*|error*) echo "purge-probe-spaces: 查询失败: $LIST"; exit 1 ;;
esac
if [ -z "$LIST" ]; then echo "purge-probe-spaces: 无测试空间"; exit 0; fi
printf '%s\n' "$LIST" | sed 's/^/  - /'
n=$(printf '%s\n' "$LIST" | grep -c .)
if [ "$DRY" = "1" ]; then echo "purge-probe-spaces --dry-run: 命中 $n 个（未删除）"; exit 0; fi

ids=$(printf '%s\n' "$LIST" | cut -d'|' -f1 | sed "s/^/'/;s/$/'/" | paste -sd,)
# pages.parent_id 是 RESTRICT：先解开父子链，避免级联删被外键卡住。
out=$(sq "UPDATE pages SET parent_id=NULL WHERE space_id IN ($ids) OR parent_id IN (SELECT id FROM pages WHERE space_id IN ($ids))")
case "$out" in ERROR*|error*) echo "purge-probe-spaces: 解链失败: $out"; exit 1 ;; esac
out=$(sq "DELETE FROM spaces WHERE id IN ($ids)")
case "$out" in ERROR*|error*) echo "purge-probe-spaces: 删除失败: $out"; exit 1 ;; esac
echo "purge-probe-spaces: 删除 $n 个测试空间（解链 $(printf '%s' "$out" | sed 's/[^0-9]//g') 页）"
echo "  剩余空间 $(sq 'SELECT count(*) FROM spaces')、页 $(sq 'SELECT count(*) FROM pages WHERE deleted_at IS NULL')、图谱边 $(sq 'SELECT count(*) FROM page_edges')"
