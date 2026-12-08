#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
VJ=/tmp/kh_pv_$RUN.txt; EJ=/tmp/kh_pe_$RUN.txt; AJ=/tmp/kh_pa_$RUN.txt
rm -f "$VJ" "$EJ" "$AJ"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }

node dist/main.js > smoke_p.log 2>&1 &
SRV=$!; trap 'kill $SRV 2>/dev/null; rm -f "$VJ" "$EJ" "$AJ"' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done

# admin login + space + tree
curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"ACL $RUN\"}")
SID=$(jget "$SP" id)
R=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"root\"}"); RID=$(jget "$R" id)
C=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"parentId\":\"$RID\",\"title\":\"child\"}"); CID=$(jget "$C" id)
G=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"parentId\":\"$CID\",\"title\":\"grand\"}"); GID=$(jget "$G" id)
chk "tree-created" "yes" "$([ -n "$RID$CID$GID" ] && echo yes)"

# invite viewer V and editor E
for ROLE in viewer editor; do
  JAR=$VJ; [ "$ROLE" = editor ] && JAR=$EJ
  INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"$ROLE$RUN@kh.local\",\"role\":\"$ROLE\",\"spaceId\":\"$SID\"}")
  TOK=$(jget "$INV" token)
  curl -s -c "$JAR" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"$ROLE$RUN@kh.local\",\"password\":\"Viewer12345\"}"
done
VC=$(csrf "$VJ")
VID=$(curl -s -b "$VJ" $BASE/auth/me | sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p')

# 1 viewer sees root/child/grand
for P in "$RID" "$CID" "$GID"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" -b "$VJ" $BASE/pages/$P); chk "viewer-can-view" 200 "$code"
done

# 2 admin sets none exception for viewer on child
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$CID/acl -d "{\"userId\":\"$VID\",\"level\":\"none\"}")
chk "set-acl-none" 200 "$code"

# 3 nearest-ancestor none blocks child AND grandchild for viewer
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$VJ" $BASE/pages/$CID); chk "viewer-child-blocked" 404 "$code"
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$VJ" $BASE/pages/$GID); chk "viewer-grand-blocked" 404 "$code"
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$VJ" $BASE/pages/$RID); chk "viewer-root-still-ok" 200 "$code"

# 4 viewer write denied (403), editor write allowed (200)
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$VJ" -H "x-csrf-token: $VC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"parentId\":\"$RID\",\"title\":\"v-new\"}")
chk "viewer-create-403" 403 "$code"
EC=$(csrf "$EJ")
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$EJ" -H "x-csrf-token: $EC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"parentId\":\"$RID\",\"title\":\"e-new\"}")
chk "editor-create-201" 201 "$code"

# 5 move cycle guard: move root under its own descendant grand
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages/$RID/move -d "{\"parentId\":\"$GID\"}")
chk "move-cycle-403" 403 "$code"

# 6 soft delete subtree: delete child -> child & grand gone for admin
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" -H "x-csrf-token: $AC" -X DELETE $BASE/pages/$CID); chk "delete-child" 200 "$code"
code=$(curl -s -o /dev/null -w "%{http_code}" -b "$AJ" $BASE/pages/$GID); chk "grand-cascade-gone" 404 "$code"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
