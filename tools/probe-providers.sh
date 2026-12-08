#!/usr/bin/env bash
# 对所有已存 Provider 执行「测试并刷新」发现结果。用法：bash tools/probe-providers.sh [apiBase]
set -uo pipefail
BASE="${1:-http://127.0.0.1:4000}"
AJ="$(mktemp)"; trap 'rm -f "$AJ"' EXIT
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@kh.local","password":"change_me_admin"}'
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
curl -s -b "$AJ" "$BASE/admin/providers" | python3 -c '
import json,sys
for p in json.load(sys.stdin): print(p["id"], p["name"])
' | while read -r id name; do
  echo "== $name"
  curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
    -X POST "$BASE/admin/providers/$id/test?refresh=true"
  echo
done