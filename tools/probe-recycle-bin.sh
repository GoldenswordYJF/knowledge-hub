#!/usr/bin/env bash
# 随手贴回收站探针（R-1409）：建页→删除→列表→浏览内容→恢复→再删→彻底删除→列表消失。
# 依赖线上 API（默认 4000）与 admin 账号；只操作自己新建的探针页。
set -uo pipefail

BASE="${BASE:-http://127.0.0.1:4000/api/v1}"
EMAIL="${KH_EMAIL:-admin@kh.local}"
PASS="${KH_PASS:-change_me_admin}"
FAIL=0
ok()   { echo "PASS $*"; }
bad()  { echo "FAIL $*"; FAIL=$((FAIL+1)); }

TOKEN=$(curl -sS -X POST "$BASE/auth/device/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"deviceName\":\"probe-recycle\",\"platform\":\"probe\"}" \
  | jq -r '.accessToken // empty')
[ -n "$TOKEN" ] || { echo "FAIL login"; exit 1; }
AUTH="Authorization: Bearer $TOKEN"

SPACE=$(curl -sS -X POST "$BASE/spaces/inbox" -H "$AUTH" | jq -r '.id')
[ -n "$SPACE" ] && [ "$SPACE" != "null" ] || { echo "FAIL inbox"; exit 1; }

TITLE="探针回收站 $(date +%s)"
PAGE=$(curl -sS -X POST "$BASE/pages" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"spaceId\":\"$SPACE\",\"title\":\"$TITLE\",\"type\":\"note\",\"content\":{\"markdown\":\"回收站正文探针\"}}" \
  | jq -r '.id')
[ -n "$PAGE" ] && [ "$PAGE" != "null" ] || { echo "FAIL create"; exit 1; }

curl -sS -X DELETE "$BASE/pages/$PAGE" -H "$AUTH" >/dev/null

curl -sS "$BASE/spaces/$SPACE/trash" -H "$AUTH" | jq -e --arg id "$PAGE" 'any(.[]; .id==$id)' >/dev/null \
  && ok "trash list contains deleted page" || bad "trash list missing page"

curl -sS "$BASE/spaces/$SPACE/pages?limit=100" -H "$AUTH" | jq -e --arg id "$PAGE" '(.items | any(.[]; .id==$id)) | not' >/dev/null \
  && ok "main list hides deleted page" || bad "main list still shows deleted page"

CODE=$(curl -sS -o /tmp/trash-content.json -w '%{http_code}' "$BASE/pages/$PAGE/trash-content" -H "$AUTH")
[ "$CODE" = "200" ] && jq -e --arg t "$TITLE" '.title==$t and .myLevel=="viewer"' /tmp/trash-content.json >/dev/null \
  && ok "trash-content readable (viewer)" || bad "trash-content code=$CODE"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/pages/$PAGE" -H "$AUTH")
[ "$CODE" = "404" ] && ok "normal endpoint 404 for trashed page" || bad "normal endpoint code=$CODE (want 404)"

curl -sS -X POST "$BASE/pages/bulk-restore" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"ids\":[\"$PAGE\"]}" | jq -e '.restored==1' >/dev/null \
  && ok "restore" || bad "restore"

curl -sS "$BASE/spaces/$SPACE/pages?limit=100" -H "$AUTH" | jq -e --arg id "$PAGE" 'any(.items[]; .id==$id)' >/dev/null \
  && ok "restored page back in main list" || bad "restored page missing from main list"

curl -sS -X DELETE "$BASE/pages/$PAGE" -H "$AUTH" >/dev/null
curl -sS -X POST "$BASE/pages/bulk-purge" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"ids\":[\"$PAGE\"]}" | jq -e '.deletedPages==1' >/dev/null \
  && ok "purge" || bad "purge"

curl -sS "$BASE/spaces/$SPACE/trash" -H "$AUTH" | jq -e --arg id "$PAGE" 'any(.[]; .id==$id) | not' >/dev/null \
  && ok "purged page gone from trash" || bad "purged page still in trash"

echo "---"
[ "$FAIL" -eq 0 ] && echo "ALL PASS" || { echo "$FAIL FAIL"; exit 1; }
