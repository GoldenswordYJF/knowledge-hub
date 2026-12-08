#!/usr/bin/env bash
# M1-C.3 冒烟：Provider 自动发现/保存契约/路由管理 + 全库问答 SSE（含会话续聊/落库/门禁）。
# 运行：bash smoke-c3.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
CHAT="http://172.29.64.1:8080"; EMB="http://172.29.64.1:8081"
CHAT_MODEL=$(curl -s --max-time 5 "$CHAT/v1/models" | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"][0]["id"])' 2>/dev/null)
[ -n "$CHAT_MODEL" ] || { echo "ABORT: 8080 未返回模型"; exit 2; }
RUN="$(date +%s)$$"
AJ=/tmp/kh_c3_$RUN.txt
rm -f "$AJ"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
wait_index(){ local pid=$1 i; for i in $(seq 1 40); do
  [ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$pid' and c.index_version=p.index_version")" -gt 0 ] && break; sleep 3; done; }
req(){ # method path [json] -> BODY/CODE
  local m=$1 p=$2 d=${3:-}
  local out
  if [ -n "$d" ]; then
    out=$(curl -s -m 30 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X "$m" "$BASE$p" -d "$d")
  else
    out=$(curl -s -m 30 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -X "$m" "$BASE$p")
  fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}

for i in $(seq 1 10); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $CHAT/v1/models)" = "200" ] && break; sleep 2
done
chk "chat-up-8080" "200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $CHAT/v1/models | tr -d '\r')"
chk "embed-up-8081" "200" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $EMB/v1/models | tr -d '\r')"

psql "DELETE FROM model_routes WHERE provider_id IN (SELECT id FROM model_providers WHERE name LIKE 'c3-%')" >/dev/null
psql "DELETE FROM model_providers WHERE name LIKE 'c3-%'" >/dev/null

if pgrep -f "node dist/main.js" >/dev/null 2>&1 || pgrep -f "node dist/worker-main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
API_LOG="smoke_c3_api_$RUN.log"; WORKER_LOG="smoke_c3_worker_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
node dist/worker-main.js > "$WORKER_LOG" 2>&1 & WRK=$!
cleanup(){
  kill $SRV $WRK 2>/dev/null
  psql "UPDATE model_providers SET enabled=true WHERE name='local-basalt'" >/dev/null
  psql "DELETE FROM chat_sessions WHERE user_id=(SELECT id FROM users WHERE email='$ADMIN_EMAIL') AND title LIKE '%$RUN%'" >/dev/null
  psql "DELETE FROM pages WHERE space_id IN (SELECT id FROM spaces WHERE name LIKE 'C3 %')" >/dev/null
  psql "DELETE FROM spaces WHERE name LIKE 'C3 %'" >/dev/null
  psql "DELETE FROM model_routes WHERE provider_id IN (SELECT id FROM model_providers WHERE name LIKE 'c3-%')" >/dev/null
  psql "DELETE FROM model_providers WHERE name LIKE 'c3-%'" >/dev/null
  rm -f "$AJ" /tmp/kh_c3_sse_$RUN.txt
}
trap cleanup EXIT
for i in $(seq 1 30); do sleep 3; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*3))s pid=$SRV alive=$(kill -0 $SRV 2>/dev/null && echo yes || echo no) health=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $BASE/health)"
sed -n '1,5p' "$API_LOG" | sed 's/\x1b\[[0-9;]*m//g'
for i in $(seq 1 15); do grep -q "consuming" "$WORKER_LOG" 2>/dev/null && break; sleep 2; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")

# 1 发现：URL 归一化（裸根 / /v1 / 尾斜杠）与能力参数
req GET /admin/providers
chk "providers-list-200" "200" "$CODE"
chk "providers-list-no-key" "yes" "$(echo "$BODY" | grep -q apiKeyEnc || echo yes)"
req POST /admin/providers/discover "{\"baseUrl\":\"$EMB\"}"
chk "discover-bare-root-200" "200" "$CODE"
chk "discover-canonical-v1" "yes" "$(echo "$BODY" | grep -q "\"canonicalBaseUrl\":\"$EMB/v1\"" && echo yes)"
chk "discover-embed-model" "yes" "$(echo "$BODY" | grep -q '"id":"Qwen3-Embedding-0.6B"' && echo yes)"
req POST /admin/providers/discover "{\"baseUrl\":\"$EMB/v1/\"}"
chk "discover-trailing-slash-200" "200" "$CODE"
chk "discover-slash-canonical" "yes" "$(echo "$BODY" | grep -q "\"canonicalBaseUrl\":\"$EMB/v1\"" && echo yes)"
req POST /admin/providers/discover "{\"baseUrl\":\"$CHAT\"}"
chk "discover-chat-200" "200" "$CODE"
chk "discover-context-window" "yes" "$(echo "$BODY" | grep -Eq '"contextWindow":(null|[0-9]+)' && echo yes)"
req POST /admin/providers/discover '{"baseUrl":"ftp://x/y"}'
chk "discover-bad-protocol-400" "400" "$CODE"
req POST /admin/providers/discover '{"baseUrl":"http://127.0.0.1:59999"}'
chk "discover-unreachable-400" "400" "$CODE"
chk "discover-unreachable-reason" "yes" "$(echo "$BODY" | grep -q DISCOVERY_UNAVAILABLE && echo yes)"

# 2 保存契约：成功固定 canonical、overrides、未复探保存、非法子集
req POST /admin/providers "{\"name\":\"c3-chat-$RUN\",\"kind\":\"chat\",\"baseUrl\":\"$CHAT\",\"models\":[\"$CHAT_MODEL\"],\"overrides\":{\"$CHAT_MODEL\":{\"temperature\":0.2}}}"
chk "provider-create-201" "201" "$CODE"
PVID=$(jget "$BODY" id)
chk "provider-create-confirmed" "yes" "$(echo "$BODY" | grep -q '"canonicalConfirmed":true' && echo yes)"
chk "provider-create-no-warnings" "yes" "$(echo "$BODY" | grep -q '"warnings":\[' && echo yes)"
FETCH1=$(echo "$BODY" | sed -n 's/.*"fetchedAt":"\([^"]*\)".*/\1/p' | head -1)
chk "provider-create-fetched" "yes" "$([ -n "$FETCH1" ] && echo yes)"
chk "provider-create-override" "yes" "$(echo "$BODY" | grep -q '"temperature":0.2' && echo yes)"
req POST /admin/providers "{\"name\":\"c3-bad-$RUN\",\"kind\":\"chat\",\"baseUrl\":\"$CHAT\",\"models\":[\"not-a-model\"]}"
chk "provider-bad-model-400" "400" "$CODE"
req POST /admin/providers "{\"name\":\"c3-chat-$RUN\",\"kind\":\"chat\",\"baseUrl\":\"$CHAT\"}"
chk "provider-duplicate-400" "400" "$CODE"
chk "provider-duplicate-code" "yes" "$(echo "$BODY" | grep -q DUPLICATE_PROVIDER_NAME && echo yes)"
req PATCH "/admin/providers/$PVID" "{\"name\":\"c3-chat-$RUN-renamed\"}"
chk "provider-patch-name-200" "200" "$CODE"
FETCH2=$(echo "$BODY" | sed -n 's/.*"fetchedAt":"\([^"]*\)".*/\1/p' | head -1)
chk "provider-patch-no-reprobe" "$FETCH1" "$FETCH2"
chk "provider-patch-keeps-override" "yes" "$(echo "$BODY" | grep -q '"temperature":0.2' && echo yes)"
req PATCH "/admin/providers/$PVID" '{"overrides":{"ghost":{}}}'
chk "provider-override-ghost-400" "400" "$CODE"
chk "provider-override-ghost-code" "yes" "$(echo "$BODY" | grep -q OVERRIDES_KEY_NOT_IN_SNAPSHOT && echo yes)"
req PATCH "/admin/providers/$PVID" '{"baseUrl":"http://127.0.0.1:59999/v1"}'
chk "provider-reprobe-fail-200" "200" "$CODE"
chk "provider-reprobe-fail-warn" "yes" "$(echo "$BODY" | grep -q discovery_unavailable && echo yes)"
chk "provider-reprobe-fail-unconfirmed" "yes" "$(echo "$BODY" | grep -q '"canonicalConfirmed":false' && echo yes)"
req PATCH "/admin/providers/$PVID" "{\"baseUrl\":\"$CHAT/v1\"}"
chk "provider-reprobe-ok-200" "200" "$CODE"
chk "provider-reprobe-ok-confirmed" "yes" "$(echo "$BODY" | grep -q '"canonicalConfirmed":true' && echo yes)"
req POST "/admin/providers/$PVID/test"
chk "provider-test-ok" "yes" "$(echo "$BODY" | grep -q '"ok":true' && echo yes)"
req POST "/admin/providers/$PVID/test?refresh=true"
chk "provider-test-refresh" "yes" "$(echo "$BODY" | grep -q '"refreshed":true' && echo yes)"

# 3 嵌入探测：8090 之类无 /embeddings 的端点 → 400 EMBEDDINGS_NOT_REACHABLE
req POST /admin/providers "{\"name\":\"c3-emb-bad-$RUN\",\"kind\":\"embedding\",\"baseUrl\":\"$CHAT\",\"models\":[\"$CHAT_MODEL\"]}"
chk "embedding-probe-fail-400" "400" "$CODE"
chk "embedding-probe-fail-code" "yes" "$(echo "$BODY" | grep -q EMBEDDINGS_NOT_REACHABLE && echo yes)"

# 4 路由：非 global 400（embedding 专用码），global 写入生效
req PUT /admin/routes '{"scopeType":"space","scopeId":"x","purpose":"embedding","providerId":"01900000-0000-7000-8000-00000000e001","model":"qwen3-embedding-0.6b"}'
chk "route-nonglobal-embedding-400" "400" "$CODE"
chk "route-nonglobal-embedding-code" "yes" "$(echo "$BODY" | grep -q EMBEDDING_ROUTE_GLOBAL_ONLY && echo yes)"
req PUT /admin/routes '{"scopeType":"space","purpose":"chat","providerId":"01900000-0000-7000-8000-00000000e001","model":"x"}'
chk "route-nonglobal-chat-400" "400" "$CODE"
chk "route-nonglobal-chat-code" "yes" "$(echo "$BODY" | grep -q VALIDATION_ERROR && echo yes)"
req PUT /admin/routes "{\"purpose\":\"assist\",\"providerId\":\"$PVID\",\"model\":\"$CHAT_MODEL\",\"params\":{\"temperature\":0.1}}"
chk "route-put-assist-200" "200" "$CODE"
req GET /admin/routes
chk "route-get-assist" "yes" "$(echo "$BODY" | grep -q '"purpose":"assist"' && echo yes)"
chk "route-get-embedding" "yes" "$(echo "$BODY" | grep -q '"purpose":"embedding"' && echo yes)"
chk "route-get-chat-model" "yes" "$(echo "$BODY" | grep -q "\"model\":\"$CHAT_MODEL\"" && echo yes)"

echo "ADMIN-RESULT pass=$pass fail=$fail"

# 5 全库问答 SSE：真实索引 → 检索 → 模型 → 引用 → 落库 → 会话续聊
sse(){ # $1 request json -> /tmp/kh_c3_sse_$RUN.txt
  curl -sN -m 300 -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
    -X POST "$BASE/ai/chat" -d "$1" > "/tmp/kh_c3_sse_$RUN.txt"
  SSE=$(cat "/tmp/kh_c3_sse_$RUN.txt")
}

RS=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C3 RAG $RUN\"}")
RSID=$(jget "$RS" id)
chk "rag-space-created" "yes" "$([ -n "$RSID" ] && echo yes)"
RTERM="备份周期$RUN"
RP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$RSID\",\"title\":\"C3 维护手册 $RUN\",\"content\":{\"markdown\":\"# 维护手册\\n\\n${RTERM} 的例行备份每天一次，保留 30 天。故障演练每季度一次。\"}}")
RPID=$(jget "$RP" id); wait_index "$RPID"
chk "rag-page-indexed" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$RPID'")" -gt 0 ] && echo yes)"

# 5.1 门禁（开流前）：Provider 停用 → 503 + MODEL_PROVIDER_DISABLED
psql "UPDATE model_providers SET enabled=false WHERE name='local-basalt'" >/dev/null
req POST /ai/chat "{\"spaceIds\":[\"$RSID\"],\"message\":\"${RTERM} 的备份频率？\",\"mode\":\"qa\"}"
chk "rag-gate-503" "503" "$CODE"
chk "rag-gate-code" "yes" "$(echo "$BODY" | grep -q MODEL_PROVIDER_DISABLED && echo yes)"
psql "UPDATE model_providers SET enabled=true WHERE name='local-basalt'" >/dev/null

# 5.2 首轮问答：meta/delta/citations/done，引用可见，落库
sse "{\"spaceIds\":[\"$RSID\"],\"message\":\"${RTERM} 的备份频率和保留天数是多少？\",\"mode\":\"qa\"}"
chk "rag-meta" "yes" "$(echo "$SSE" | grep -q '^event: meta' && echo yes)"
chk "rag-delta" "yes" "$(echo "$SSE" | grep -q '^event: delta' && echo yes)"
chk "rag-citations-event" "yes" "$(echo "$SSE" | grep -q '^event: citations' && echo yes)"
chk "rag-done" "yes" "$(echo "$SSE" | grep -q '^event: done' && echo yes)"
chk "rag-no-error" "yes" "$(echo "$SSE" | grep -q '^event: error' || echo yes)"
chk "rag-verified" "yes" "$(echo "$SSE" | grep -q '"verified":true' && echo yes)"
chk "rag-citation-item" "yes" "$(echo "$SSE" | grep -q '"chunkId"' && echo yes)"
SID1=$(echo "$SSE" | sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' | head -1)
chk "rag-session-id" "yes" "$([ -n "$SID1" ] && echo yes)"
chk "rag-msg-count-1" "2" "$(psql "select count(*) from chat_messages where session_id='$SID1'")"
chk "rag-msg-user-saved" "1" "$(psql "select count(*) from chat_messages where session_id='$SID1' and role='user'")"
chk "rag-citation-persisted" "yes" "$([ "$(psql "select count(*) from message_citations mc join chat_messages m on m.id=mc.message_id where m.session_id='$SID1'")" -gt 0 ] && echo yes)"
chk "rag-citation-live-ok" "yes" "$([ "$(psql "select count(*) from message_citations mc join chat_messages m on m.id=mc.message_id join pages p on p.id=mc.page_id join chunks c on c.id=mc.chunk_id and c.index_version=mc.index_version where m.session_id='$SID1' and mc.status='ok' and mc.index_version=p.index_version")" -gt 0 ] && echo yes)"

# 5.3 续聊：同 sessionId，历史落库增至 4 条，meta 会话不变
sse "{\"sessionId\":\"$SID1\",\"spaceIds\":[\"$RSID\"],\"message\":\"保留多少天？\",\"mode\":\"qa\"}"
chk "rag-resume-meta" "yes" "$(echo "$SSE" | grep -q "^data: .*\"sessionId\":\"$SID1\"" && echo yes)"
chk "rag-resume-done" "yes" "$(echo "$SSE" | grep -q '^event: done' && echo yes)"
chk "rag-msg-count-2" "4" "$(psql "select count(*) from chat_messages where session_id='$SID1'")"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true