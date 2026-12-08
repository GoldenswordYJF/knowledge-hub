#!/usr/bin/env bash
# M1-E.3 冒烟：备份触发 → Worker pg_dump+对象镜像 → manifest/计数校验；并发与权限。
# 运行：bash smoke-e3.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4016}" NODE_ENV=development
export BACKUP_DIR="${BACKUP_DIR:-var/backups}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"; AJ=/tmp/kh_e3_a_$RUN.txt; NJ=/tmp/kh_e3_n_$RUN.txt
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
jget(){ python3 -c 'import json,sys;d=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    d=d.get(k) if isinstance(d,dict) else None
print("" if d is None else (json.dumps(d,ensure_ascii=False) if isinstance(d,(dict,list)) else d))' "$1"; }
req(){ local jar=$1 tok=$2 m=$3 p=$4 data=${5:-}; local out
  if [ -n "$data" ]; then out=$(curl -s -m 30 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -H 'content-type: application/json' -X "$m" "$BASE$p" -d "$data")
  else out=$(curl -s -m 30 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -X "$m" "$BASE$p"); fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}; }
wait_status(){ local id=$1 want=$2 i st; for i in $(seq 1 120); do
    st=$(psql "SELECT status FROM backups WHERE id='$id'");
    [ "$st" = "$want" ] && { echo "$st"; return 0; }
    [ "$st" = "failed" ] && { echo failed; return 1; }
    sleep 1; done; echo timeout; return 1; }

API_LOG="smoke_e3_api_$RUN.log"; WORKER_LOG="smoke_e3_worker_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
node dist/worker-main.js > "$WORKER_LOG" 2>&1 & WRK=$!
BK_IDS=(); MEMBER="e3m$RUN@kh.local"; SID=""
cleanup(){
  kill $WRK $SRV 2>/dev/null
  psql "DELETE FROM invites WHERE email='$MEMBER'" >/dev/null
  psql "DELETE FROM users WHERE email='$MEMBER'" >/dev/null
  for id in "${BK_IDS[@]:-}"; do
    [ -n "$id" ] || continue
    psql "DELETE FROM backups WHERE id='$id'" >/dev/null
    rm -rf "$BACKUP_DIR/$id"
  done
  rm -f "$AJ" "$NJ" "$API_LOG" "$WORKER_LOG"
}
trap cleanup EXIT

for i in $(seq 1 40); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(csrf "$AJ")
[ -n "$AC" ] || { echo "ABORT: 登录失败"; tail -20 "$API_LOG"; exit 2; }

# 1) 触发备份
req "$AJ" "$AC" POST /admin/backups '{"kind":"manual"}'
chk "backup-create-202" 202 "$CODE"
BID=$(echo "$BODY" | jget id)
chk "backup-id" "yes" "$([ -n "$BID" ] && echo yes)"
BK_IDS+=("$BID")
st=$(wait_status "$BID" success); chk "backup-success" success "$st"
BJSON=$(curl -s -b "$AJ" "$BASE/admin/backups")
echo "$BJSON" > "/tmp/kh_e3_list_$RUN.json"
chk "backup-list-has-id" "yes" "$(python3 -c 'import json,sys;print("yes" if any(b["id"]==sys.argv[1] for b in json.load(open(sys.argv[2]))) else "no")' "$BID" "/tmp/kh_e3_list_$RUN.json")"
chk "backup-manifest-format" "kh-backup-v1" "$(psql "SELECT manifest->>'format' FROM backups WHERE id='$BID'")"
chk "backup-dump-bytes" "yes" "$([ "$(psql "SELECT (manifest->'database'->>'bytes')::bigint FROM backups WHERE id='$BID'")" -gt 0 ] && echo yes)"
chk "backup-counts-pages" "$(psql "SELECT count(*) FROM pages")" "$(psql "SELECT (manifest->'counts'->>'pages')::int FROM backups WHERE id='$BID'")"
chk "backup-counts-chunks" "$(psql "SELECT count(*) FROM chunks")" "$(psql "SELECT (manifest->'counts'->>'chunks')::int FROM backups WHERE id='$BID'")"
chk "backup-storage-path" t "$(psql "SELECT storage_path IS NOT NULL FROM backups WHERE id='$BID'")"
chk "backup-manifest-file" "yes" "$([ -f "$BACKUP_DIR/$BID/manifest.json" ] && echo yes)"
chk "backup-objects-mirrored" "yes" "$([ -d "$BACKUP_DIR/$BID/objects" ] && echo yes)"

# 2) 并发保护：预置运行中记录 → 409
FAKE="0190a000-0000-7000-8000-$(printf '%012d' $((RUN % 1000000000000)))"
psql "INSERT INTO backups (id,kind,status) VALUES ('$FAKE','manual','running')" >/dev/null
req "$AJ" "$AC" POST /admin/backups '{"kind":"manual"}'
chk "backup-concurrent-409" 409 "$CODE"
psql "DELETE FROM backups WHERE id='$FAKE'" >/dev/null

# 3) 权限：空间管理员 403
SPACE=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/spaces" -d "{\"name\":\"E3 $RUN\",\"slug\":\"e3-$RUN\"}")
SID=$(echo "$SPACE" | jget id)
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/invites" \
  -d "{\"email\":\"$MEMBER\",\"role\":\"space_admin\",\"spaceId\":\"$SID\"}")
TOK=$(echo "$INV" | jget token)
curl -s -o /dev/null -X POST "$BASE/invites/$TOK/accept" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"MemberPassw0rd!23"}' "$MEMBER")"
curl -s -c "$NJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$MEMBER" "MemberPassw0rd!23")"
NC=$(csrf "$NJ")
req "$NJ" "$NC" GET /admin/backups
chk "backup-space-admin-403" 403 "$CODE"
req "$NJ" "$NC" POST /admin/backups '{}'
chk "backup-trigger-space-admin-403" 403 "$CODE"
psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
psql "DELETE FROM invites WHERE space_id='$SID'" >/dev/null
psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null

# 4) 参数校验
req "$AJ" "$AC" POST /admin/backups '{"kind":"bogus"}'
chk "backup-kind-400" 400 "$CODE"

echo "----"
echo "PASS=$pass FAIL=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
[ "$fail" -eq 0 ]