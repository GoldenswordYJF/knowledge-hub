#!/usr/bin/env bash
# 局域网入口冒烟：从 WSL 以 LAN IP 访问 Windows 上的静态站点+反代。
set -uo pipefail
BASE="${1:-http://127.0.0.1:5173}"
AJ="$(mktemp)"; trap 'rm -f "$AJ"' EXIT
code() { curl -s -o /dev/null -w '%{http_code}' -m 10 "$@"; }
echo "index: $(code "$BASE/")"
echo "login: $(code -c "$AJ" -X POST "$BASE/auth/login" -H 'content-type: application/json' -d '{"email":"admin@kh.local","password":"change_me_admin"}')"
echo "me: $(curl -s -m 10 -b "$AJ" "$BASE/auth/me" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("email"),d.get("displayName"),d.get("canMaintain"))')"
echo "search: $(curl -s -m 10 -b "$AJ" "$BASE/search?q=%E5%A4%87%E4%BB%BD" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d.get("items",d if isinstance(d,list) else [])))') 条"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
echo "providers: $(code -b "$AJ" "$BASE/admin/providers")"
printf 'sse: '
curl -s -N -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/ai/chat" -d '{"message":"备份保留多少天？"}' |
  grep -a -m3 -E 'event: (meta|delta|done)' | tr '\n' ' '; echo