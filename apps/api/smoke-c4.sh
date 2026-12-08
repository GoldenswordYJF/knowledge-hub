#!/usr/bin/env bash
# M1-C.4 冒烟：会话列表/历史回放（批量 ACL 重鉴权·遮蔽·page_deleted）+ 无答案阈值 + 会话删除。
# 运行：bash smoke-c4.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_c4_a_$RUN.txt; VJ=/tmp/kh_c4_v_$RUN.txt
rm -f "$AJ" "$VJ" "/tmp/kh_c4_sse_$RUN.txt"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
req(){ # jar csrf method path -> BODY/CODE
  local jar=$1 tok=$2 m=$3 p=$4 out
  out=$(curl -s -m 30 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -X "$m" "$BASE$p")
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}
wait_index(){ local pid=$1 i; for i in $(seq 1 40); do
  [ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$pid' and c.index_version=p.index_version")" -gt 0 ] && break; sleep 3; done; }

if pgrep -f "node dist/main.js" >/dev/null 2>&1 || pgrep -f "node dist/worker-main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
API_LOG="smoke_c4_api_$RUN.log"; WORKER_LOG="smoke_c4_worker_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
node dist/worker-main.js > "$WORKER_LOG" 2>&1 & WRK=$!
cleanup(){
  kill $SRV $WRK 2>/dev/null
  psql "DELETE FROM chat_sessions WHERE scope->'spaceIds' @> to_jsonb(ARRAY[(SELECT id::text FROM spaces WHERE name='C4 $RUN')])::jsonb" >/dev/null
  psql "DELETE FROM chat_sessions WHERE user_id=(SELECT id FROM users WHERE email='c4v$RUN@kh.local')" >/dev/null
  psql "DELETE FROM pages WHERE space_id IN (SELECT id FROM spaces WHERE name LIKE 'C4 %')" >/dev/null
  psql "DELETE FROM spaces WHERE name LIKE 'C4 %'" >/dev/null
  rm -f "$AJ" "$VJ" "/tmp/kh_c4_sse_$RUN.txt"
}
trap cleanup EXIT
for i in $(seq 1 30); do sleep 3; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*3))s"
for i in $(seq 1 15); do grep -q "consuming" "$WORKER_LOG" 2>/dev/null && break; sleep 2; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")

# 1 准备：空间 + viewer 成员 + 页面（真实索引）
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C4 $RUN\"}")
SID=$(jget "$SP" id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/invites -d "{\"email\":\"c4v$RUN@kh.local\",\"role\":\"viewer\",\"spaceId\":\"$SID\"}")
TOK=$(jget "$INV" token)
curl -s -c "$VJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'content-type: application/json' -d "{\"email\":\"c4v$RUN@kh.local\",\"password\":\"Viewer12345\"}"
VC=$(csrf "$VJ"); VID=$(psql "select id from users where email='c4v$RUN@kh.local'")
chk "viewer-member" "yes" "$([ -n "$VID" ] && echo yes)"
TERM="备份周期$RUN"
RP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"C4 运维手册 $RUN\",\"content\":{\"markdown\":\"# 运维\\n\\n${TERM} 的例行备份每天一次，保留 30 天。\"}}")
RPID=$(jget "$RP" id); wait_index "$RPID"
chk "page-indexed" "yes" "$([ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$RPID' and c.index_version=p.index_version")" -gt 0 ] && echo yes)"

sse(){ # $1 jar $2 csrf $3 request json
  curl -sN -m 300 -b "$1" -H "x-csrf-token: $2" -H 'content-type: application/json' \
    -X POST "$BASE/ai/chat" -d "$3" > "/tmp/kh_c4_sse_$RUN.txt"
  SSE=$(cat "/tmp/kh_c4_sse_$RUN.txt")
}

# 2 会员问答 → 会话列表 + 历史回放（引用可见）
sse "$VJ" "$VC" "{\"spaceIds\":[\"$SID\"],\"message\":\"${TERM} 的备份频率和保留天数是多少？\",\"mode\":\"qa\"}"
chk "chat-meta" "yes" "$(echo "$SSE" | grep -q '^event: meta' && echo yes)"
chk "chat-citation" "yes" "$(echo "$SSE" | grep -q '"chunkId"' && echo yes)"
VSID=$(echo "$SSE" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -1)
chk "chat-session" "yes" "$([ -n "$VSID" ] && echo yes)"

req "$VJ" "$VC" GET "/ai/sessions"
chk "sessions-200" "200" "$CODE"
chk "sessions-own" "yes" "$(echo "$BODY" | grep -q "$VSID" && echo yes)"
chk "sessions-count" "yes" "$(echo "$BODY" | grep -q '"messageCount":2' && echo yes)"
req "$AJ" "$AC" GET "/ai/sessions"
chk "sessions-not-leak" "yes" "$(echo "$BODY" | grep -q "$VSID" || echo yes)"

req "$VJ" "$VC" GET "/ai/sessions/$VSID/messages"
chk "history-200" "200" "$CODE"
chk "history-visible" "yes" "$(echo "$BODY" | grep -q '"hidden":false' && echo yes)"
chk "history-title" "yes" "$(echo "$BODY" | grep -q "C4 运维手册 $RUN" && echo yes)"
chk "history-status-ok" "yes" "$(echo "$BODY" | grep -q '"status":"ok"' && echo yes)"
chk "history-snippet" "yes" "$(echo "$BODY" | grep -q '"snippet"' && echo yes)"
req "$AJ" "$AC" GET "/ai/sessions/$VSID/messages"
chk "history-foreign-404" "404" "$CODE"

# 3 无答案阈值：无关问题 → canned + 无引用 + meta.noAnswer
sse "$VJ" "$VC" "{\"spaceIds\":[\"$SID\"],\"message\":\"红烧肉怎么做？\",\"mode\":\"qa\"}"
chk "noanswer-meta" "yes" "$(echo "$SSE" | grep -q '"noAnswer":true' && echo yes)"
chk "noanswer-text" "yes" "$(echo "$SSE" | grep -q '知识库中未找到相关内容' && echo yes)"
chk "noanswer-no-citations" "yes" "$(echo "$SSE" | grep -q '"items":\[\]' && echo yes)"
chk "noanswer-verified" "yes" "$(echo "$SSE" | grep -q '"verified":true' && echo yes)"
NSID=$(echo "$SSE" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -1)
chk "noanswer-msg-saved" "2" "$(psql "select count(*) from chat_messages where session_id='$NSID'")"

# 4 撤权：同会话历史引用脱敏（标题/片段不泄漏）
psql "DELETE FROM space_members WHERE space_id='$SID' AND user_id='$VID'" >/dev/null
req "$VJ" "$VC" GET "/ai/sessions/$VSID/messages"
chk "history-revoked-200" "200" "$CODE"
chk "history-revoked-hidden" "yes" "$(echo "$BODY" | grep -q '"hidden":true' && echo yes)"
chk "history-revoked-no-title" "yes" "$(echo "$BODY" | grep -q "C4 运维手册 $RUN" || echo yes)"
chk "history-revoked-no-snippet" "yes" "$(echo "$BODY" | grep -q '"snippet"' || echo yes)"

# 5 page_deleted：物删页面 → citations.page_id 置空；历史派生 page_deleted
psql "DELETE FROM pages WHERE id='$RPID'" >/dev/null
req "$VJ" "$VC" GET "/ai/sessions/$VSID/messages"
chk "history-pagedel-200" "200" "$CODE"
chk "history-pagedel-status" "yes" "$(echo "$BODY" | grep -q '"status":"page_deleted"' && echo yes)"
chk "history-pagedel-hidden" "yes" "$(echo "$BODY" | grep -q '"hidden":true' && echo yes)"

# 6 删除会话：204 → 历史 404 → 列表不含
req "$VJ" "$VC" DELETE "/ai/sessions/$VSID"
chk "session-delete-204" "204" "$CODE"
req "$VJ" "$VC" GET "/ai/sessions/$VSID/messages"
chk "session-deleted-404" "404" "$CODE"
req "$VJ" "$VC" GET "/ai/sessions"
chk "session-list-absent" "yes" "$(echo "$BODY" | grep -q "$VSID" || echo yes)"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true