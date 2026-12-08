#!/usr/bin/env bash
# M1-E.4 冒烟：30 天清理 job —— 同事务先写 page_deleted 再物删；chunks/对象回收；未到期页保留。
# 运行：bash smoke-e4.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4018}" NODE_ENV=development
export KH_RETENTION_WARMUP_MS=600000
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"; AJ=/tmp/kh_e4_a_$RUN.txt; F1=/tmp/kh_e4_1_$RUN.md; F2=/tmp/kh_e4_2_$RUN.md
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
jget(){ python3 -c 'import json,sys;d=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else d)' "$1"; }
req(){ local jar=$1 tok=$2 m=$3 p=$4 data=${5:-}; local out
  if [ -n "$data" ]; then out=$(curl -s -m 60 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -H 'content-type: application/json' -X "$m" "$BASE$p" -d "$data")
  else out=$(curl -s -m 60 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -X "$m" "$BASE$p"); fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}; }
upload(){ curl -s -m 60 -b "$AJ" -H "x-csrf-token: $AC" -F "file=@$1;type=text/markdown" -F "spaceId=$SID" "$BASE/uploads"; }
wait_chunk(){ local pid=$1 i; for i in $(seq 1 40); do
  [ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$pid' and c.index_version=p.index_version")" -gt 0 ] && return 0
  sleep 2; done; return 1; }

API_LOG="smoke_e4_api_$RUN.log"; WORKER_LOG="smoke_e4_worker_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
node dist/worker-main.js > "$WORKER_LOG" 2>&1 & WRK=$!
SESS="0190b000-0000-7000-8000-$(printf '%012d' $((RUN % 1000000000000)))"
SID=""
cleanup(){
  kill $WRK $SRV 2>/dev/null
  psql "DELETE FROM chat_sessions WHERE id='$SESS'" >/dev/null
  if [ -n "${SID:-}" ]; then
    local ids keys
    ids=$(psql "SELECT DISTINCT o.id FROM objects o JOIN page_objects po ON po.object_id=o.id JOIN pages p ON p.id=po.page_id WHERE p.space_id='$SID'")
    keys=$(psql "SELECT DISTINCT o.storage_key FROM objects o JOIN page_objects po ON po.object_id=o.id JOIN pages p ON p.id=po.page_id WHERE p.space_id='$SID'")
    for sk in $keys; do rm -f "var/objects/$sk"; done
    psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
    for oid in $ids; do psql "DELETE FROM objects WHERE id='$oid'" >/dev/null; done
    psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  fi
  rm -f "$AJ" "$F1" "$F2" "$API_LOG" "$WORKER_LOG"
}
trap cleanup EXIT

for i in $(seq 1 40); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(csrf "$AJ"); ADMIN_ID=$(psql "SELECT id FROM users WHERE email='$ADMIN_EMAIL'")
[ -n "$AC" ] || { echo "ABORT: 登录失败"; tail -20 "$API_LOG"; exit 2; }

printf '# 过期文档\n\n这是一篇用于保留期清理冒烟的被删文档，内容足够生成至少一个块。\n' > "$F1"
printf '# 未到期文档\n\n这篇文档刚被删除，不应被清理。\n' > "$F2"
SID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/spaces" \
  -d "{\"name\":\"E4 $RUN\",\"slug\":\"e4-$RUN\"}" | jget id)
U1=$(upload "$F1"); P1=$(echo "$U1" | jget pageId); O1=$(echo "$U1" | jget objectId)
chk "page1-created" "yes" "$([ -n "$P1" ] && echo yes)"
wait_chunk "$P1" || true
CH1=$(psql "SELECT id FROM chunks WHERE page_id='$P1' LIMIT 1")
SK1=$(psql "SELECT storage_key FROM objects WHERE id='$O1'")
chk "page1-indexed" "yes" "$([ -n "$CH1" ] && echo yes)"

# 预置问答引用（6b 断言所需）
MSG="0190b000-0000-7000-8000-$(printf '%012d' $(((RUN+1) % 1000000000000)))"
CIT="0190b000-0000-7000-8000-$(printf '%012d' $(((RUN+2) % 1000000000000)))"
psql "INSERT INTO chat_sessions (id,user_id,scope,title) VALUES ('$SESS','$ADMIN_ID','{}'::jsonb,'e4 smoke')" >/dev/null
psql "INSERT INTO chat_messages (id,session_id,user_id,role,content) VALUES ('$MSG','$SESS','$ADMIN_ID','assistant','引用测试')" >/dev/null
psql "INSERT INTO message_citations (id,message_id,chunk_id,page_id,ordinal,index_version,status) SELECT '$CIT','$MSG',c.id,c.page_id,c.ordinal,c.index_version,'ok' FROM chunks c WHERE c.id='$CH1'" >/dev/null
chk "citation-seeded" 1 "$(psql "SELECT count(*) FROM message_citations WHERE id='$CIT'")"

# 软删并回拨 40 天
req "$AJ" "$AC" DELETE "/pages/$P1"
chk "page1-soft-deleted" 200 "$CODE"
psql "UPDATE pages SET deleted_at = now() - interval '40 days' WHERE id='$P1'" >/dev/null
# 第二篇：刚删除，未到期
U2=$(upload "$F2"); P2=$(echo "$U2" | jget pageId)
wait_chunk "$P2" || true
req "$AJ" "$AC" DELETE "/pages/$P2"
chk "page2-soft-deleted" 200 "$CODE"

req "$AJ" "$AC" POST /admin/retention/purge
chk "purge-200" 200 "$CODE"
chk "purge-deleted-one" 1 "$(echo "$BODY" | jget deletedPages)"
chk "purge-citations-marked" 1 "$(echo "$BODY" | jget citationsMarked)"
chk "purge-objects-removed" 1 "$(echo "$BODY" | jget objectsRemoved)"
chk "page1-gone" 0 "$(psql "SELECT count(*) FROM pages WHERE id='$P1'")"
chk "page1-chunks-gone" 0 "$(psql "SELECT count(*) FROM chunks WHERE page_id='$P1'")"
chk "page1-object-gone" 0 "$(psql "SELECT count(*) FROM objects WHERE id='$O1'")"
chk "page1-bytes-gone" no "$([ -f "var/objects/$SK1" ] && echo yes || echo no)"
chk "citation-page-deleted-status" page_deleted "$(psql "SELECT status FROM message_citations WHERE id='$CIT'")"
chk "citation-page-id-null" "" "$(psql "SELECT COALESCE(page_id::text,'') FROM message_citations WHERE id='$CIT'")"
chk "citation-chunk-id-null" "" "$(psql "SELECT COALESCE(chunk_id::text,'') FROM message_citations WHERE id='$CIT'")"
chk "page2-kept" 1 "$(psql "SELECT count(*) FROM pages WHERE id='$P2'")"

# 权限：未认证不可触发
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/admin/retention/purge")
chk "purge-anon-401" 401 "$code"

echo "----"
echo "PASS=$pass FAIL=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
[ "$fail" -eq 0 ]