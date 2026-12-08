#!/usr/bin/env bash
# 7.7 第 8 行探针：删除父页 → 子树不可检索 → 恢复 → 子树恢复；物删不误伤其他页。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT/apps/api"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4014}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-fs}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_tr_$RUN.txt
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

if pgrep -f "^node dist/(worker-main|main).js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑"; exit 2
fi
node dist/main.js >/tmp/kh_tr_api_$RUN.log 2>&1 & SRV=$!
node dist/worker-main.js >/tmp/kh_tr_worker_$RUN.log 2>&1 & WRK=$!
SID=""; PIDS=""
cleanup(){
  kill $SRV $WRK 2>/dev/null
  [ -n "$SID" ] && psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
  [ -n "$SID" ] && psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  rm -f "$AJ"
}
trap cleanup EXIT
for i in $(seq 1 20); do sleep 3; [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $BASE/health)" = "200" ] && break; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
[ -n "$AC" ] || { echo "FAIL login"; exit 1; }

SID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"TR $RUN\"}" | jget id)
PID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages \
  -d "{\"spaceId\":\"$SID\",\"title\":\"父页 $RUN\",\"content\":{\"markdown\":\"# 父页\\n\\n唯一词 trashroot$RUN 用于检索断言。\"}}" | jget id)
CID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages \
  -d "{\"spaceId\":\"$SID\",\"parentId\":\"$PID\",\"title\":\"子页 $RUN\",\"content\":{\"markdown\":\"# 子页\\n\\n唯一词 trashchild$RUN 用于检索断言。\"}}" | jget id)
chk "pages-created" "yes" "$([ -n "$PID" ] && [ -n "$CID" ] && echo yes)"
for i in $(seq 1 30); do sleep 2; n=$(psql "SELECT count(*) FROM chunks WHERE page_id IN ('$PID','$CID')"); [ "$n" -gt 0 ] && break; done
chk "pages-indexed" "2" "$(psql "SELECT count(DISTINCT page_id) FROM chunks WHERE page_id IN ('$PID','$CID')")"

srch(){ curl -s -b "$AJ" "$BASE/search?q=$1&spaceIds=$SID" ; }
hit(){ echo "$1" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(str(any(i.get("pageId")==sys.argv[1] for i in d.get("items",[]))).lower())' "$2"; }
chk "search-before-parent" "true" "$(hit "$(srch trashroot$RUN)" "$PID")"
chk "search-before-child" "true" "$(hit "$(srch trashchild$RUN)" "$CID")"

curl -s -b "$AJ" -H "x-csrf-token: $AC" -X DELETE $BASE/pages/$PID >/dev/null
chk "search-after-parent-deleted" "false" "$(hit "$(srch trashroot$RUN)" "$PID")"
chk "search-child-hidden" "false" "$(hit "$(srch trashchild$RUN)" "$CID")"
chk "trash-lists-root-subtree" "yes" "$(curl -s -b "$AJ" $BASE/spaces/$SID/trash | python3 -c 'import sys,json;d=json.load(sys.stdin);print("yes" if any(r["id"]==sys.argv[1] and r.get("subtreeDocs")==2 for r in d) else "no")' "$PID")"
RS=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages/bulk-restore -d "{\"ids\":[\"$PID\"]}" | jget restored)
chk "restore-restored-subtree" "2" "$RS"
chk "search-after-restore" "true" "$(hit "$(srch trashchild$RUN)" "$CID")"

curl -s -b "$AJ" -H "x-csrf-token: $AC" -X DELETE $BASE/pages/$CID >/dev/null
curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages/bulk-purge -d "{\"ids\":[\"$CID\"]}" >/dev/null
chk "purge-child-gone" "0" "$(psql "SELECT count(*) FROM pages WHERE id='$CID'")"
chk "purge-keeps-parent" "true" "$(hit "$(srch trashroot$RUN)" "$PID")"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/purge-probe-spaces.sh" >/dev/null 2>&1 || true
exit $fail