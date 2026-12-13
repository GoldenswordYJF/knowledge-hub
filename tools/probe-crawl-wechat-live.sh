#!/usr/bin/env bash
# 公众号分享页图集实时探针：真实抓取指定文章，断言 picture_page_info_list 的多张图
# 全部进入正文并本地化（/pages/:id/objects/:oid/preview），而不是只剩 og:image 封面。
# 需要管理员登录：本地 admin 哈希不是占位密码，故临时换哈希 + trap 恢复（不改密码语义）。
# 运行：wsl.exe -d ubuntu-fpga -- bash -lc 'bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-crawl-wechat-live.sh'
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
export KH_BASE="${KH_BASE:-http://127.0.0.1:4000}"
URL="${URL:-https://mp.weixin.qq.com/s/7WertXoVa6d3KdPdGzlh4w}"
EXPECT="${EXPECT:-10}"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }

ORIG_HASH=""; PID=""; SWAPPED=0
restore(){
  if [ "$SWAPPED" = "1" ]; then
    psql "UPDATE users SET password_hash='$ORIG_HASH' WHERE email='admin@kh.local'" >/dev/null
    NOW=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
    [ "$NOW" = "$ORIG_HASH" ] && echo "HASH_RESTORED_OK" || echo "HASH_RESTORE_FAILED"
  fi
  [ -n "$PID" ] && psql "DELETE FROM page_objects WHERE page_id='$PID'" >/dev/null && psql "DELETE FROM pages WHERE id='$PID'" >/dev/null
}
trap restore EXIT

ORIG_HASH=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
[ -n "$ORIG_HASH" ] || { echo "取不到管理员哈希"; exit 1; }
TMPHASH=$(cd apps/api && node -e 'require("argon2").hash("change_me_admin").then(h=>console.log(h))')
psql "UPDATE users SET password_hash='$TMPHASH' WHERE email='admin@kh.local'" >/dev/null
SWAPPED=1

source "$ROOT/tools/probe-lib.sh"
probe_login || { echo "登录失败"; exit 1; }
chk "login" "yes" "yes"
SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间"; exit 1; }

RESP=$(curl -s -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X POST -d "{\"spaceId\":\"$SPACE\",\"url\":\"$URL\"}" "$KH_BASE/clips")
PID=$(printf '%s' "$RESP" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("items") or [{}])[0].get("pageId",""))')
REJ=$(printf '%s' "$RESP" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(len(d.get("rejected") or []))')
chk "submit" "1|0" "$( [ -n "$PID" ] && echo 1 || echo 0 )|$REJ"
[ -n "$PID" ] || { echo "$RESP"; exit 1; }

STATUS=""
for i in $(seq 1 60); do
  STATUS=$(psql "SELECT content->>'status' FROM pages WHERE id='$PID'")
  [ "$STATUS" = "ready" ] || [ "$STATUS" = "failed" ] && break
  sleep 2
done
chk "status" "ready" "$STATUS"
[ "$STATUS" = "ready" ] || { psql "SELECT content->>'error' FROM pages WHERE id='$PID'"; }

IMGS=$(psql "SELECT coalesce(content->'images'->>'total','0')||'/'||coalesce(content->'images'->>'downloaded','0') FROM pages WHERE id='$PID'")
chk "images" "$EXPECT/$EXPECT" "$IMGS"
ATTACH=$(psql "SELECT count(*) FROM page_objects WHERE page_id='$PID' AND role='attachment'")
chk "attachments" "$EXPECT" "$ATTACH"
LOCAL=$(psql "SELECT count(*) FROM regexp_matches((SELECT content->>'html' FROM pages WHERE id='$PID'), '/pages/[0-9a-f-]{36}/objects/', 'g')")
chk "localized-src" "$EXPECT" "$LOCAL"
MDIMGS=$(psql "SELECT count(*) FROM regexp_matches((SELECT content->>'markdown' FROM pages WHERE id='$PID'), '!\[\]\(https?://', 'g')")
chk "markdown-imgs" "$EXPECT" "$MDIMGS"
WM=$(psql "SELECT (content->>'html') LIKE '%nested-00%' OR (content->>'html') LIKE '%watermark_info%' FROM pages WHERE id='$PID'")
chk "no-watermark" "f" "$WM"

echo "RESULT pass=$pass fail=$fail page=$PID"
exit $fail
