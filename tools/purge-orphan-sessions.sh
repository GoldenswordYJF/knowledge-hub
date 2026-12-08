#!/usr/bin/env bash
# 硬删「scope 里引用了已删除空间」的问答会话（测试空间被 purge-test-data.sh 删掉后留下的死引用）。
# 级联由库约束完成：chat_sessions → chat_messages → message_citations。
# 判定口径：只要 scope->'spaceIds' 里有任何一个 id 在 spaces 里不存在，整条会话就删（含同时引用活空间的会话）。
# 删前把三份表的相关行 COPY 成 CSV 存到 apps/api/var/backups/，可整批回灌。
# 用法：bash tools/purge-orphan-sessions.sh --dry-run | --apply
set -u
cd "$(dirname "$0")/.." || exit 1
MODE="${1:-}"
case "$MODE" in
  --dry-run) : ;;
  --apply)   : ;;
  *) echo "用法: bash tools/purge-orphan-sessions.sh --dry-run|--apply"; exit 2 ;;
esac
sq() { docker exec -i kh-pg psql -U kh -d kh -q -tA -c "$1" 2>&1 | tr -d '\r'; }
die() { case "$1" in ERROR*|error*) echo "purge-orphan-sessions: $2 失败: $1"; exit 1 ;; esac; }

ORPHAN="SELECT s.id FROM chat_sessions s
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.scope->'spaceIds') AS e(x)
                 WHERE NOT EXISTS (SELECT 1 FROM spaces sp WHERE sp.id = e.x::uuid))"

n_sess=$(sq "WITH o AS ($ORPHAN) SELECT count(*) FROM o"); die "$n_sess" "会话计数"
n_msg=$(sq "SELECT count(*) FROM chat_messages m WHERE m.session_id IN ($ORPHAN)"); die "$n_msg" "消息计数"
n_cit=$(sq "SELECT count(*) FROM message_citations c WHERE c.message_id IN (SELECT m.id FROM chat_messages m WHERE m.session_id IN ($ORPHAN))"); die "$n_cit" "引用计数"
n_all=$(sq "SELECT count(*) FROM chat_sessions"); die "$n_all" "会话总数"
n_alive=$(sq "SELECT count(*) FROM chat_sessions s WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.scope->'spaceIds') AS e(x) WHERE EXISTS (SELECT 1 FROM spaces sp WHERE sp.id = e.x::uuid))"); die "$n_alive" "活引用计数"
n_pagedel=$(sq "SELECT count(*) FROM chat_sessions s WHERE s.page_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = s.page_id)"); die "$n_pagedel" "page_id 悬空计数"

echo "会话总数=$n_all 引用活空间=$n_alive 待删(引用已删空间)=$n_sess 连带消息=$n_msg 连带引用=$n_cit page_id 悬空=$n_pagedel"
sq "WITH o AS ($ORPHAN) SELECT '  已删空间 '||(e.x)||' → '||count(*)||' 条' FROM chat_sessions s JOIN o ON o.id = s.id, jsonb_array_elements_text(s.scope->'spaceIds') e(x) WHERE NOT EXISTS (SELECT 1 FROM spaces sp WHERE sp.id = e.x::uuid) GROUP BY e.x ORDER BY count(*) DESC LIMIT 10"

[ "$MODE" = "--dry-run" ] && { echo "DRY_RUN：未做任何修改"; exit 0; }

stamp=$(date +%Y%m%d-%H%M%S)
dir="apps/api/var/backups"
mkdir -p "$dir"
for t in chat_sessions chat_messages message_citations; do
  case "$t" in
    chat_sessions) w="WHERE id IN ($ORPHAN)";;
    chat_messages) w="WHERE session_id IN ($ORPHAN)";;
    *) w="WHERE message_id IN (SELECT m.id FROM chat_messages m WHERE m.session_id IN ($ORPHAN))";;
  esac
  docker exec kh-pg psql -U kh -d kh -qc "\copy (SELECT * FROM $t $w) TO STDOUT WITH CSV HEADER" > "$dir/orphan-$t-$stamp.csv" 2>"$dir/orphan-$t-$stamp.err"
  rc=$?
  # 正文里带换行，wc -l 会把一条记录数成好几行（实测 524 条消息被数成 719 行），必须按 CSV 记录数
  lines=$(python3 -c "import csv,sys;print(sum(1 for _ in csv.reader(open(sys.argv[1],newline='',encoding='utf-8')))-1)" "$dir/orphan-$t-$stamp.csv" 2>/dev/null || echo "?")
  echo "备份 $t → $dir/orphan-$t-$stamp.csv rc=$rc records=$lines"
  [ "$rc" -eq 0 ] || { echo "备份失败，终止（现网未改动）"; exit 1; }
done

del=$(sq "DELETE FROM chat_sessions WHERE id IN ($ORPHAN) RETURNING id" | wc -l); die "$del" "删除"
after_sess=$(sq "SELECT count(*) FROM chat_sessions")
after_msg=$(sq "SELECT count(*) FROM chat_messages")
after_cit=$(sq "SELECT count(*) FROM message_citations")
still=$(sq "WITH o AS ($ORPHAN) SELECT count(*) FROM o"); die "$still" "复查"
echo "删除后：会话 $after_sess（原 $n_all，删 $del） 消息 $after_msg 引用 $after_cit 残留死引用 $still"
sha256sum "$dir"/orphan-*-"$stamp".csv | sed 's|apps/api/var/backups/||'
[ "$still" = "0" ] || { echo "仍有死引用会话，检查判定口径"; exit 1; }
echo "APPLY 完成：备份在 $dir/orphan-*-$stamp.csv（pg 侧回灌用 \copy 逆序：sessions → messages → citations）"
