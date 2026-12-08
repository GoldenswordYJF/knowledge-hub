#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
JAR=/tmp/kh_cookies.txt
rm -f "$JAR"
pkill -9 -f "node dist/main.js" 2>/dev/null
sleep 1

node dist/main.js > smoke_serve.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT

# wait for readiness
ready=no
for i in $(seq 1 18); do
  sleep 5
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 http://127.0.0.1:4010/health 2>/dev/null)
  if [ "$code" = "200" ]; then ready=yes; echo "READY after $((i*5))s"; break; fi
done
[ "$ready" = "no" ] && { echo "SERVER NEVER READY"; tail -20 smoke_serve.log; exit 1; }

echo "== 1. health (public) =="
curl -s -w " [%{http_code}]\n" http://127.0.0.1:4010/health

echo "== 2. me without auth (expect 401) =="
curl -s -o /dev/null -w "[%{http_code}]\n" http://127.0.0.1:4010/auth/me

echo "== 3. login admin (expect 200 + cookies) =="
curl -s -c "$JAR" -w "\n[%{http_code}]\n" -X POST http://127.0.0.1:4010/auth/login \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
echo "-- cookies set:"; grep -E "kh_session|kh_csrf" "$JAR" | awk '{print $6, $7}'

echo "== 4. me with session (expect 200 + user) =="
curl -s -b "$JAR" -w "\n[%{http_code}]\n" http://127.0.0.1:4010/auth/me

CSRF=$(awk '/kh_csrf/{print $7}' "$JAR")
echo "== 5. logout WITHOUT csrf header (expect 403) =="
curl -s -o /dev/null -w "[%{http_code}]\n" -b "$JAR" -X POST http://127.0.0.1:4010/auth/logout

echo "== 6. logout WITH csrf header (expect 204) =="
curl -s -o /dev/null -w "[%{http_code}]\n" -b "$JAR" -H "x-csrf-token: $CSRF" -X POST http://127.0.0.1:4010/auth/logout

echo "== 7. me after logout (expect 401) =="
curl -s -o /dev/null -w "[%{http_code}]\n" -b "$JAR" http://127.0.0.1:4010/auth/me

echo "== 8. wrong password (expect 401) =="
curl -s -o /dev/null -w "[%{http_code}]\n" -X POST http://127.0.0.1:4010/auth/login \
  -H 'Content-Type: application/json' -d '{"email":"admin@kh.local","password":"wrongpass"}'

echo "DONE"
