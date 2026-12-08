#!/usr/bin/env bash
# M1-C.5 冒烟：文档内问答 /ai/page-ask（整篇入上下文 / 超限页内检索 / 续聊 / 未索引 / 权限）。
# 运行：bash smoke-c5.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
# 冒烟用小阈值触发“超限走页内检索”分支（生产默认 60000）。
export RAG_PAGE_FULL_TOKENS="${RAG_PAGE_FULL_TOKENS:-1200}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_c5_a_$RUN.txt; VJ=/tmp/kh_c5_v_$RUN.txt
rm -f "$AJ" "$VJ" "/tmp/kh_c5_sse_$RUN.txt"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
wait_index(){ local pid=$1 i; for i in $(seq 1 40); do
  [ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$pid' and c.index_version=p.index_version")" -gt 0 ] && break; sleep 3; done; }

if pgrep -f "node dist/main.js" >/dev/null 2>&1 || pgrep -f "node dist/worker-main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
API_LOG="smoke_c5_api_$RUN.log"; WORKER_LOG="smoke_c5_worker_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
node dist/worker-main.js > "$WORKER_LOG" 2>&1 & WRK=$!
cleanup(){
  kill $SRV $WRK 2>/dev/null
  psql "DELETE FROM chat_sessions WHERE scope->'spaceIds' @> to_jsonb(ARRAY[(SELECT id::text FROM spaces WHERE name='C5 $RUN')])::jsonb" >/dev/null
  psql "DELETE FROM chat_sessions WHERE user_id=(SELECT id FROM users WHERE email='c5v$RUN@kh.local')" >/dev/null
  psql "DELETE FROM pages WHERE space_id IN (SELECT id FROM spaces WHERE name LIKE 'C5%')" >/dev/null
  psql "DELETE FROM spaces WHERE name LIKE 'C5%'" >/dev/null
  rm -f "$AJ" "$VJ" "/tmp/kh_c5_sse_$RUN.txt"
}
trap cleanup EXIT
for i in $(seq 1 30); do sleep 3; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*3))s"
for i in $(seq 1 15); do grep -q "consuming" "$WORKER_LOG" 2>/dev/null && break; sleep 2; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")

# 1 空间 + 短文档（整篇路径）+ 长文档（页内检索路径）
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C5 $RUN\"}")
SID=$(jget "$SP" id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"
PUTERM="部署窗口$RUN"
P=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"C5 发布手册 $RUN\",\"content\":{\"markdown\":\"# 发布窗口\\n\\n${PUTERM} 为每周三 02:00 至 04:00。\"}}")
PID=$(jget "$P" id); wait_index "$PID"
chk "short-page-indexed" "yes" "$([ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$PID' and c.index_version=p.index_version")" -gt 0 ] && echo yes)"

LONGTERM="夜间窗口$RUN"
LONG=""
for i in $(seq 1 40); do LONG+="## 第${i}节\\n\\n本段用于填充文档长度，例行维护说明第 ${i} 条，内容不含特殊结论。\\n\\n"; done
LONG+="## 结论\\n\\n${LONGTERM} 定在每周日 01:00。"
LP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"C5 长文档 $RUN\",\"content\":{\"markdown\":\"# 长文档\\n\\n${LONG}\"}}")
LPID=$(jget "$LP" id); wait_index "$LPID"
LCH=$(psql "select count(*) from chunks where page_id='$LPID'")
chk "long-page-indexed" "yes" "$([ "$LCH" -gt 0 ] && echo yes)"

sse(){ # $1 request json
  curl -sN -m 300 -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
    -X POST "$BASE/ai/page-ask" -d "$1" > "/tmp/kh_c5_sse_$RUN.txt"
  SSE=$(cat "/tmp/kh_c5_sse_$RUN.txt")
}

# 2 短文档：整篇入上下文 → 引用 + 落库 + 会话挂页
sse "{\"pageId\":\"$PID\",\"message\":\"${PUTERM} 在什么时间？\"}"
chk "short-meta" "yes" "$(echo "$SSE" | grep -q '^event: meta' && echo yes)"
chk "short-meta-page" "yes" "$(echo "$SSE" | grep -q "\"pageId\":\"$PID\"" && echo yes)"
chk "short-delta" "yes" "$(echo "$SSE" | grep -q '^event: delta' && echo yes)"
chk "short-citations" "yes" "$(echo "$SSE" | grep -q '"chunkId"' && echo yes)"
chk "short-done" "yes" "$(echo "$SSE" | grep -q '^event: done' && echo yes)"
chk "short-no-error" "yes" "$(echo "$SSE" | grep -q '^event: error' || echo yes)"
PSID=$(echo "$SSE" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -1)
chk "short-session" "yes" "$([ -n "$PSID" ] && echo yes)"
chk "short-session-page" "$PID" "$(psql "select page_id from chat_sessions where id='$PSID'")"
chk "short-msgs" "2" "$(psql "select count(*) from chat_messages where session_id='$PSID'")"

# 3 续聊：同会话 + 同页 → 4 条；串页 → 404
sse "{\"pageId\":\"$PID\",\"sessionId\":\"$PSID\",\"message\":\"是每周三吗？\"}"
chk "resume-done" "yes" "$(echo "$SSE" | grep -q '^event: done' && echo yes)"
chk "resume-same-session" "yes" "$(echo "$SSE" | grep -q "$PSID" && echo yes)"
chk "resume-msgs" "4" "$(psql "select count(*) from chat_messages where session_id='$PSID'")"
OUT=$(curl -s -m 20 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/ai/page-ask" -d "{\"pageId\":\"$LPID\",\"sessionId\":\"$PSID\",\"message\":\"跨页续聊？\"}")
chk "cross-page-session-404" "404" "${OUT##*$'\n'}"

# 4 长文档：超过阈值 → 页内混合检索，仍能引用
sse "{\"pageId\":\"$LPID\",\"message\":\"${LONGTERM}\"}"
chk "long-delta" "yes" "$(echo "$SSE" | grep -q '^event: delta' && echo yes)"
chk "long-citations" "yes" "$(echo "$SSE" | grep -q "\"pageId\":\"$LPID\"" && echo yes)"
chk "long-done" "yes" "$(echo "$SSE" | grep -q '^event: done' && echo yes)"
chk "long-verified" "yes" "$(echo "$SSE" | grep -q '"verified":true' && echo yes)"
LSID=$(echo "$SSE" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -1)
chk "long-msgs" "2" "$(psql "select count(*) from chat_messages where session_id='$LSID'")"

# 5 未索引：页面索引版本与块不一致 → 409 PAGE_NOT_INDEXED
NP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"C5 未索引 $RUN\",\"content\":{\"markdown\":\"# 未索引\\n\\n这段不会被索引。\"}}")
NPID=$(jget "$NP" id); wait_index "$NPID"
psql "UPDATE pages SET index_version = index_version + 1 WHERE id='$NPID'" >/dev/null
OUT=$(curl -s -m 30 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/ai/page-ask" -d "{\"pageId\":\"$NPID\",\"message\":\"说了什么？\"}")
chk "not-indexed-409" "409" "${OUT##*$'\n'}"
chk "not-indexed-code" "yes" "$(echo "${OUT%$'\n'*}" | grep -q PAGE_NOT_INDEXED && echo yes)"

# 6 权限：其他空间成员访问该页 → 403
SX=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C5X $RUN\"}")
SXID=$(jget "$SX" id)
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/invites -d "{\"email\":\"c5v$RUN@kh.local\",\"role\":\"viewer\",\"spaceId\":\"$SXID\"}")
TOK=$(jget "$INV" token)
curl -s -c "$VJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'content-type: application/json' -d "{\"email\":\"c5v$RUN@kh.local\",\"password\":\"Viewer12345\"}"
VC=$(csrf "$VJ")
OUT=$(curl -s -m 30 -w '\n%{http_code}' -b "$VJ" -H "x-csrf-token: $VC" -H 'content-type: application/json' \
  -X POST "$BASE/ai/page-ask" -d "{\"pageId\":\"$PID\",\"message\":\"我能看吗？\"}")
chk "foreign-page-403" "403" "${OUT##*$'\n'}"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true