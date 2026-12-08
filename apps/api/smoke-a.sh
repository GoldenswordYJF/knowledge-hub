#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN_ID="$(date +%s)$$"
NEW_EMAIL="u$RUN_ID@kh.local"
NEW_PASSWORD="Newpass12345"
AJ=/tmp/kh_admin_$RUN_ID.txt   # admin cookie jar
NJ=/tmp/kh_new_$RUN_ID.txt     # new user cookie jar
rm -f "$AJ" "$NJ"
pass=0; fail=0
chk(){ local name=$1 want=$2 got=$3; if [ "$got" = "$want" ]; then echo "PASS $name ($got)"; pass=$((pass+1)); else echo "FAIL $name want=$want got=$got"; fail=$((fail+1)); fi; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }

node dist/main.js > smoke_a.log 2>&1 &
SRV=$!; trap 'kill $SRV 2>/dev/null; rm -f "$AJ" "$NJ"' EXIT
ready=no
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && { ready=yes; break; }; done
[ "$ready" = "no" ] && { echo "SERVER NEVER READY"; tail -20 smoke_a.log; exit 1; }
echo "READY"

# 1 admin login
curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" $BASE/auth/me)
chk "admin-me" 200 "$code"

# 2 admin creates space
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"Smoke Space $RUN_ID\",\"kind\":\"internal\"}")
SID=$(echo "$SP" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
[ -n "$SID" ] && echo "space id=$SID" || echo "space body=$SP"
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

# 3 admin lists /admin/users
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" $BASE/admin/users)
chk "admin-users-200" 200 "$code"

# 4 admin invites role=admin into space
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"$NEW_EMAIL\",\"role\":\"space_admin\",\"spaceId\":\"$SID\"}")
TOK=$(echo "$INV" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
chk "invite-created" "yes" "$([ -n "$TOK" ] && echo yes)"

# 5 new user accepts invite (public) -> login + session
code=$(curl -s -c "$NJ" -o /dev/null -w "%{http_code}" -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"$NEW_EMAIL\",\"password\":\"$NEW_PASSWORD\"}")
chk "accept-200" 200 "$code"
NC=$(csrf "$NJ")

# 6 new user (space-admin) sees the space
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$NJ" $BASE/spaces)
chk "newuser-spaces" 200 "$code"
mrole=$(curl -s -b "$NJ" $BASE/spaces | grep -o "\"myRole\":\"[a-z]*\"" | head -1)
chk "newuser-role-admin" '"myRole":"admin"' "$mrole"

# 7 ROW10: space-admin hits system endpoint -> 403
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$NJ" $BASE/admin/users)
chk "spaceadmin-admin403" 403 "$code"

# 8 space-admin lists members
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$NJ" -H "x-csrf-token: $NC" $BASE/spaces/$SID/members)
chk "members-list" 200 "$code"

# 9 space-admin missing csrf on mutation -> 403
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$NJ" -H 'Content-Type: application/json' -X POST $BASE/spaces/$SID/members -d "{\"userId\":\"$(curl -s -b "$AJ" $BASE/auth/me | sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p')\",\"role\":\"editor\"}")
chk "member-add-noCsrf-403" 403 "$code"

# 10 space-admin with csrf cannot grant beyond viewer/editor/admin (system_admin not settable via member role) — valid editor add of admin user
ADMIN_ID=$(curl -s -b "$AJ" $BASE/auth/me | sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p')
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$NJ" -H "x-csrf-token: $NC" -H 'Content-Type: application/json' -X POST $BASE/spaces/$SID/members -d "{\"userId\":\"$ADMIN_ID\",\"role\":\"editor\"}")
chk "member-add-existing-409" 409 "$code"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
