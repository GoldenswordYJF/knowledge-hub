#!/usr/bin/env bash
# M1-E.1 冒烟：系统参数分组读取/变更摘要/权限，上传上限保存即生效。
# 运行：bash smoke-e1.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4012}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_e1_a_$RUN.txt; NJ=/tmp/kh_e1_n_$RUN.txt
BIG=/tmp/kh_e1_big_$RUN.txt
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
jget(){ python3 -c 'import json,sys;d=json.load(sys.stdin);
for k in sys.argv[1].split("."):
    d=d.get(k,{}) if isinstance(d,dict) else {}
print(d if not isinstance(d,(dict,list)) else json.dumps(d,ensure_ascii=False))' "$1"; }
req(){ # jar csrf method path [data] -> CODE/BODY
  local jar=$1 tok=$2 m=$3 p=$4 data=${5:-}
  local out
  if [ -n "$data" ]; then
    out=$(curl -s -m 30 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -H 'content-type: application/json' -X "$m" "$BASE$p" -d "$data")
  else
    out=$(curl -s -m 30 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -X "$m" "$BASE$p")
  fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}

API_LOG="smoke_e1_api_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
cleanup(){
  kill $SRV 2>/dev/null
  psql "UPDATE system_settings SET value='100'::jsonb WHERE key='upload.max_mb'" >/dev/null
  psql "UPDATE system_settings SET value='30'::jsonb WHERE key='retention.days'" >/dev/null
  psql "DELETE FROM invites WHERE email='e1m$RUN@kh.local'" >/dev/null
  psql "DELETE FROM users WHERE email='e1m$RUN@kh.local'" >/dev/null
  if [ -n "${OBJ_SHA:-}" ]; then
    psql "DELETE FROM objects WHERE sha256='$OBJ_SHA'" >/dev/null
    rm -f "var/objects/source/${OBJ_SHA:0:2}/${OBJ_SHA:2:2}/$OBJ_SHA.txt"
  fi
  psql "DELETE FROM pages WHERE space_id IN (SELECT id FROM spaces WHERE name='E1 $RUN')" >/dev/null
  psql "DELETE FROM invites WHERE space_id IN (SELECT id FROM spaces WHERE name='E1 $RUN')" >/dev/null
  psql "DELETE FROM spaces WHERE name='E1 $RUN'" >/dev/null
  rm -f "$AJ" "$NJ" "$BIG" "$API_LOG"
}
trap cleanup EXIT

for i in $(seq 1 40); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(csrf "$AJ")
[ -n "$AC" ] || { echo "ABORT: admin 登录失败"; tail -20 "$API_LOG"; exit 2; }

# 1) 分组读取
req "$AJ" "$AC" GET /admin/settings
chk "settings-get-200" 200 "$CODE"
chk "settings-default-maxmb" 100 "$(echo "$BODY" | jget upload.maxMb)"
chk "settings-default-retention" 30 "$(echo "$BODY" | jget retention.days)"
chk "settings-has-updatedAt" "True" "$(echo "$BODY" | python3 -c 'import json,sys;print(bool(json.load(sys.stdin).get("updatedAt")))')"

# 2) 改为 1 MB 并验证变更摘要
req "$AJ" "$AC" PATCH /admin/settings '{"upload":{"maxMb":1}}'
chk "settings-patch-200" 200 "$CODE"
chk "settings-change-key" "upload.max_mb" "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["changes"][0]["key"])')"
req "$AJ" "$AC" GET /admin/settings
chk "settings-maxmb-1" 1 "$(echo "$BODY" | jget upload.maxMb)"

# 3) 上限立即生效：1.2 MB 文本 -> 413
head -c $((1228800)) /dev/zero | tr '\0' 'x' > "$BIG"
SPACE=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/spaces" -d "{\"name\":\"E1 $RUN\",\"slug\":\"e1-$RUN\"}")
SID=$(echo "$SPACE" | jget id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"
out=$(curl -s -m 30 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -F "file=@$BIG;type=text/plain" -F "spaceId=$SID" "$BASE/uploads")
code=${out##*$'\n'}; body=${out%$'\n'*}
chk "upload-413-at-1mb" 413 "$code"
chk "upload-413-message" "yes" "$(echo "$body" | grep -q '1 MB' && echo yes)"

# 4) 改为 5 MB 后同一文件立即通过
req "$AJ" "$AC" PATCH /admin/settings '{"upload":{"maxMb":5},"retention":{"days":14}}'
chk "settings-patch-5mb-200" 200 "$CODE"
out=$(curl -s -m 30 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -F "file=@$BIG;type=text/plain" -F "spaceId=$SID" "$BASE/uploads")
code=${out##*$'\n'}; body=${out%$'\n'*}
chk "upload-201-at-5mb" 201 "$code"
OBJ=$(echo "$body" | jget objectId)
OBJ_SHA=$(psql "SELECT sha256 FROM objects WHERE id='$OBJ'")
chk "upload-object-recorded" "yes" "$([ -n "$OBJ_SHA" ] && echo yes)"
req "$AJ" "$AC" GET /admin/settings
chk "settings-retention-14" 14 "$(echo "$BODY" | jget retention.days)"

# 5) 入参校验
req "$AJ" "$AC" PATCH /admin/settings '{"upload":{"maxMb":0}}'
chk "settings-invalid-400" 400 "$CODE"

# 6) 空间管理员 403（系统级端点）
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/invites" \
  -d "{\"email\":\"e1m$RUN@kh.local\",\"role\":\"space_admin\",\"spaceId\":\"$SID\"}")
TOK=$(echo "$INV" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("token") or d.get("invite",{}).get("token",""))')
curl -s -o /dev/null -X POST "$BASE/invites/$TOK/accept" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"MemberPassw0rd!23"}' "e1m$RUN@kh.local")"
curl -s -c "$NJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "e1m$RUN@kh.local" "MemberPassw0rd!23")"
NC=$(csrf "$NJ")
req "$NJ" "$NC" GET /admin/settings
chk "space-admin-get-403" 403 "$CODE"
req "$NJ" "$NC" PATCH /admin/settings '{"upload":{"maxMb":2}}'
chk "space-admin-patch-403" 403 "$CODE"

# 7) 恢复默认（幂等便于复跑）
req "$AJ" "$AC" PATCH /admin/settings '{"upload":{"maxMb":100},"retention":{"days":30}}'
chk "settings-restore-200" 200 "$CODE"

echo "----"
echo "PASS=$pass FAIL=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
[ "$fail" -eq 0 ]