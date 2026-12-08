#!/usr/bin/env bash
# M1-E.2 冒烟：公开 /health 不泄漏内部地址；/admin/health 汇总依赖与队列积压；权限隔离。
# 运行：bash smoke-e2.sh
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4013}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"; AJ=/tmp/kh_e2_a_$RUN.txt
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }

API_LOG="smoke_e2_api_$RUN.log"
node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
cleanup(){ kill $SRV 2>/dev/null; rm -f "$AJ" "$API_LOG"; }
trap cleanup EXIT

for i in $(seq 1 40); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done

# 1) 公开健康：只含 db/redis/storage，不含队列与模型地址
out=$(curl -s -w '\n%{http_code}' "$BASE/health"); CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
chk "health-public-200" 200 "$CODE"
chk "health-public-db" True "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["checks"]["db"]["ok"])')"
chk "health-public-redis" True "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["checks"]["redis"]["ok"])')"
chk "health-public-storage" True "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["checks"]["storage"]["ok"])')"
chk "health-public-no-queue" no "$(echo "$BODY" | grep -q 'backlog' && echo yes || echo no)"
chk "health-public-no-endpoint" no "$(echo "$BODY" | grep -Eq '127\.0\.0\.1|8080|8081' && echo yes || echo no)"

# 2) 未认证不能看运维细节
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/admin/health")
chk "admin-health-anon-401" 401 "$code"

# 3) 系统管理员看板
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(csrf "$AJ")
out=$(curl -s -w '\n%{http_code}' -b "$AJ" "$BASE/admin/health"); CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
chk "admin-health-200" 200 "$CODE"
chk "admin-health-status-not-down" True "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"] in ("ok","degraded"))')"
chk "admin-health-six-checks" True "$(echo "$BODY" | python3 -c 'import json,sys;c=json.load(sys.stdin)["checks"];print(all(k in c for k in ("db","redis","storage","chat","embed","queue")))')"
chk "admin-health-backlog-number" True "$(echo "$BODY" | python3 -c 'import json,sys;print(isinstance(json.load(sys.stdin)["checks"]["queue"]["backlog"],int))')"
chk "admin-health-warnings-array" True "$(echo "$BODY" | python3 -c 'import json,sys;print(isinstance(json.load(sys.stdin)["warnings"],list))')"
chk "admin-health-uptime" True "$(echo "$BODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["uptimeSec"]>=0)')"

echo "----"
echo "PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ]