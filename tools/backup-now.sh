#!/usr/bin/env bash
# 触发一次备份并等待完成（开发/运维辅助）。用法：bash tools/backup-now.sh [apiBase] [kind]
set -uo pipefail
BASE="${1:-http://127.0.0.1:4000}"
KIND="${2:-manual}"
AJ=$(mktemp); trap 'rm -f "$AJ"' EXIT
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "${ADMIN_EMAIL:-admin@kh.local}" "${ADMIN_PASSWORD:-change_me_admin}")"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
OUT=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/admin/backups" -d "{\"kind\":\"$KIND\"}")
ID=$(printf '%s' "$OUT" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))')
[ -n "$ID" ] || { echo "创建失败: $OUT"; exit 1; }
Q="docker exec kh-pg psql -q -U kh -d kh -tAc"
for i in $(seq 1 300); do
  ST=$($Q "select status from backups where id='$ID'" 2>/dev/null | tr -d '\r')
  [ "$ST" = "success" ] || [ "$ST" = "failed" ] && break
  sleep 1
done
echo "backup=$ID status=${ST:-timeout}"
[ "$ST" = "success" ]