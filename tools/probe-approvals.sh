#!/usr/bin/env bash
# F-31 审批中心 + 站内通知探针：未审批拒绝 → 申请 → 审批 → 生效 → 收回即时失效 → 过期。
# 自带 API/Worker 与本地「云端」桩；运行前需无其他 dist 实例。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT/apps/api"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4012}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-fs}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
STUB_PORT="${STUB_PORT:-18080}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_ap_a_$RUN.txt
BJ=/tmp/kh_ap_b_$RUN.txt
REQ=/tmp/kh_ap_req_$RUN.json
BODY=/tmp/kh_ap_body_$RUN.json
SSE=/tmp/kh_ap_sse_$RUN.txt
rm -f "$AJ" "$BJ" "$REQ" "$BODY" "$SSE"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

if pgrep -f "node dist/worker-main.js" >/dev/null 2>&1 || pgrep -f "node dist/main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi

PORT=$STUB_PORT node "$ROOT/tools/cloud-stub.mjs" >/tmp/kh_ap_stub_$RUN.log 2>&1 &
STUB=$!
node dist/main.js >/tmp/kh_ap_api_$RUN.log 2>&1 &
SRV=$!
node dist/worker-main.js >/tmp/kh_ap_worker_$RUN.log 2>&1 &
WRK=$!
SID=""; PID=""; PAGEID=""; AID=""; AID2=""; APPROVER_ID=""; BAK="probe_route_bak_$RUN"; FAILED=0
cleanup(){
  [ "$FAILED" = "1" ] && echo "---- api tail ----" && tail -30 /tmp/kh_ap_api_$RUN.log
  kill $SRV $WRK $STUB 2>/dev/null
  psql "DELETE FROM model_routes WHERE scope_type='global' AND scope_id='' AND purpose='chat'" >/dev/null
  psql "INSERT INTO model_routes SELECT * FROM $BAK" >/dev/null
  psql "DROP TABLE IF EXISTS $BAK" >/dev/null
  ids=$(printf "'%s','%s'" "$AID" "$AID2")
  psql "DELETE FROM notifications WHERE payload->>'approvalId' IN ($ids)" >/dev/null
  psql "DELETE FROM approvals WHERE id IN ($ids)" >/dev/null
  [ -n "$PID" ] && psql "DELETE FROM model_providers WHERE id='$PID'" >/dev/null
  [ -n "$APPROVER_ID" ] && psql "DELETE FROM users WHERE id='$APPROVER_ID'" >/dev/null
  [ -n "$PAGEID" ] && psql "DELETE FROM chunks WHERE page_id='$PAGEID'" >/dev/null && psql "DELETE FROM pages WHERE id='$PAGEID'" >/dev/null
  [ -n "$SID" ] && psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  rm -f "$AJ" "$BJ" "$REQ" "$BODY" "$SSE"
}
trap cleanup EXIT

for i in $(seq 1 20); do sleep 3; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 $BASE/health)" = "200" ] && break; done
echo "API ready after $((i*3))s"
for i in $(seq 1 10); do curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$STUB_PORT/v1/models" && break; sleep 1; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
[ -n "$AC" ] || { echo "FAIL login"; FAILED=1; exit 1; }

# 第二个系统管理员：用管理员密码哈希插入，验证「审批请求」通知发给审批人而非申请人。
psql "INSERT INTO users (id,email,name,password_hash,is_system_admin,kind,status)
      SELECT gen_random_uuid(), 'probe-approver-$RUN@kh.local', 'probe-approver', password_hash, true, 'member', 'active'
      FROM users WHERE email='$ADMIN_EMAIL'" >/dev/null
APPROVER_ID=$(psql "SELECT id FROM users WHERE email='probe-approver-$RUN@kh.local'")
curl -s -c "$BJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"probe-approver-$RUN@kh.local\",\"password\":\"$ADMIN_PASSWORD\"}"
BC=$(awk '/kh_csrf/{print $7}' "$BJ")

SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"AP $RUN\"}")
SID=$(echo "$SP" | jget id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

PR=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/admin/providers \
  -d "{\"name\":\"cloud-stub-$RUN\",\"kind\":\"chat\",\"baseUrl\":\"http://127.0.0.1:$STUB_PORT/v1\",\"models\":[\"cloud-test-1\"],\"cloud\":true}")
PID=$(echo "$PR" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get("provider",{}).get("id",""))')
PCLOUD=$(echo "$PR" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(str(d.get("provider",{}).get("cloud",False)).lower())')
chk "provider-created" "yes" "$([ -n "$PID" ] && echo yes)"
chk "provider-marked-cloud" "true" "$PCLOUD"

psql "CREATE TABLE $BAK AS SELECT * FROM model_routes WHERE scope_type='global' AND scope_id='' AND purpose='chat'" >/dev/null
psql "INSERT INTO model_routes (id,scope_type,scope_id,purpose,provider_id,model,params)
      VALUES ('01900000-0000-7000-8000-00000000c0de','global','','chat','$PID','cloud-test-1','{}'::jsonb)
      ON CONFLICT (scope_type,scope_id,purpose) DO UPDATE SET provider_id=excluded.provider_id, model=excluded.model, params=excluded.params" >/dev/null
RT=$(psql "SELECT provider_id||'/'||model FROM model_routes WHERE scope_type='global' AND scope_id='' AND purpose='chat'")
chk "route-to-cloud" "$PID/cloud-test-1" "$RT"

# 没有命中分块时问答走「未找到相关内容」短路，不会真正调用模型；先放一条可检索笔记。
PG=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages \
  -d "{\"spaceId\":\"$SID\",\"title\":\"cloud approval note\",\"type\":\"note\"}")
PAGEID=$(echo "$PG" | jget id)
curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$PAGEID/content \
  -d '{"markdown":"云端审批探针：这条笔记用于让检索命中，从而真正调用云端模型。cloud approval probe."}' >/dev/null
for i in $(seq 1 30); do sleep 2; [ "$(psql "SELECT count(*) FROM chunks WHERE page_id='$PAGEID'")" -gt 0 ] && break; done
chk "page-indexed" "yes" "$([ "$(psql "SELECT count(*) FROM chunks WHERE page_id='$PAGEID'")" -gt 0 ] && echo yes || echo no)"

chat_code(){
  local jar=$1 tok=$2 body=$3
  curl -s -m 20 -o "$BODY" -w '%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -H 'Content-Type: application/json' \
    -X POST $BASE/ai/chat --data-binary @"$body"
}
printf '{"message":"cloud approval probe","spaceIds":["%s"]}' "$SID" > "$REQ"

C=$(chat_code "$AJ" "$AC" "$REQ")
chk "unapproved-rejected-503" "503" "$C"
chk "unapproved-code" "CLOUD_MODEL_UNAPPROVED" "$(grep -o '"code":"[^"]*"' "$BODY" | head -1 | cut -d'"' -f4)"

OP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" $BASE/approvals/options)
chk "options-cloud-flag" "true" "$(echo "$OP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(str(any(p.get("cloud") for p in d.get("providers",[]))).lower())')"

AP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/approvals \
  -d "{\"type\":\"cloud_model\",\"targetType\":\"space\",\"targetId\":\"$SID\",\"payload\":{\"providerId\":\"$PID\",\"model\":\"cloud-test-1\",\"purposes\":[\"chat\",\"assist\"]},\"validDays\":1,\"comment\":\"probe\"}")
AID=$(echo "$AP" | jget id)
AST=$(echo "$AP" | jget status)
chk "approval-created" "pending" "$AST"
chk "approval-id" "yes" "$([ -n "$AID" ] && echo yes)"

NP=$(curl -s -b "$BJ" $BASE/notifications?limit=10)
chk "approver-notified" "True" "$(echo "$NP" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(any(i["type"]=="approval.requested" and i["payload"].get("approvalId")==sys.argv[1] for i in d["items"]))' "$AID")"

C=$(chat_code "$AJ" "$AC" "$REQ")
chk "pending-still-rejected" "503" "$C"

OK=$(curl -s -b "$BJ" -H "x-csrf-token: $BC" -H 'Content-Type: application/json' -X POST $BASE/approvals/$AID/approve -d '{"comment":"ok"}')
chk "approve-status" "approved" "$(echo "$OK" | jget status)"

NA=$(curl -s -b "$AJ" $BASE/notifications?limit=10)
chk "requester-notified" "True" "$(echo "$NA" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(any(i["type"]=="approval.approved" and i["payload"].get("approvalId")==sys.argv[1] for i in d["items"]))' "$AID")"

C=$(chat_code "$AJ" "$AC" "$REQ")
chk "approved-chat-200" "200" "$C"
grep -q '"cloud":true' "$BODY" && chk "sse-meta-cloud" "yes" "yes" || chk "sse-meta-cloud" "yes" "no"
grep -q 'cloud-test-1' "$BODY" && chk "sse-meta-model" "yes" "yes" || chk "sse-meta-model" "yes" "no"
if grep -q '云端口回答' "$BODY"; then chk "sse-answer" "yes" "yes"; else echo "---- sse body ----"; tail -c 1200 "$BODY"; echo; chk "sse-answer" "yes" "no"; fi

RV=$(curl -s -b "$BJ" -H "x-csrf-token: $BC" -H 'Content-Type: application/json' -X POST $BASE/approvals/$AID/revoke -d '{}')
chk "revoke-status" "revoked" "$(echo "$RV" | jget status)"
C=$(chat_code "$AJ" "$AC" "$REQ")
chk "revoked-rejected" "503" "$C"

NID=$(curl -s -b "$AJ" $BASE/notifications?limit=10 | python3 -c 'import sys,json;d=json.load(sys.stdin);print(next((i["id"] for i in d["items"] if not i["readAt"]),""))')
U1=$(curl -s -b "$AJ" $BASE/notifications?limit=1 | jget unread)
curl -s -b "$AJ" -H "x-csrf-token: $AC" -X POST $BASE/notifications/$NID/read >/dev/null
U2=$(curl -s -b "$AJ" $BASE/notifications?limit=1 | jget unread)
chk "notification-read-decrements" "yes" "$([ "$U1" -gt "$U2" ] && echo yes || echo no)"

# 过期：第二份审批通过后把 expires_at 改到过去，调用应拒绝且列表扫描置 expired。
AP2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/approvals \
  -d "{\"type\":\"cloud_model\",\"targetType\":\"space\",\"targetId\":\"$SID\",\"payload\":{\"providerId\":\"$PID\",\"model\":\"cloud-test-1\",\"purposes\":[\"chat\"]},\"validDays\":2}")
AID2=$(echo "$AP2" | jget id)
curl -s -b "$BJ" -H "x-csrf-token: $BC" -H 'Content-Type: application/json' -X POST $BASE/approvals/$AID2/approve -d '{}' >/dev/null
psql "UPDATE approvals SET expires_at = now() - interval '1 hour' WHERE id='$AID2'" >/dev/null
C=$(chat_code "$AJ" "$AC" "$REQ")
chk "expired-rejected" "503" "$C"
SL=$(curl -s -b "$AJ" $BASE/approvals?mine=1)
chk "expired-swept" "expired" "$(echo "$SL" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(next((i["status"] for i in d["items"] if i["id"]==sys.argv[1]),""))' "$AID2")"

echo "RESULT pass=$pass fail=$fail"
[ "$fail" = "0" ] || FAILED=1
bash "$(dirname "$0")/purge-probe-spaces.sh" >/dev/null 2>&1 || true
exit $fail