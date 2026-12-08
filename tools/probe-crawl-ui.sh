#!/usr/bin/env bash
# F-10 剪藏 UI 探针：SQL 造两条 webclip 夹具（ready / fetching），无头 Edge 读 DOM；
# 不触发真实抓取，不需要白名单，也不改线上环境；结束后硬删夹具页。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-crawl-ui.sh
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
API="${API:-http://127.0.0.1:4000}"
WEB="${WEB:-http://127.0.0.1:5173}"
API_UI="${API_UI:-http://$(hostname -I | awk '{print $1}'):4000}"
NODE="/mnt/c/Program Files/nodejs/node.exe"
OUT="$ROOT/var/crawl-ui"
mkdir -p "$OUT"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
READY=""; FETCH=""; SNAP=""; SNAPOBJ=""; HTMLP=""
cleanup(){
  [ -n "$READY" ] && psql "DELETE FROM pages WHERE id='$READY'" >/dev/null
  [ -n "$FETCH" ] && psql "DELETE FROM pages WHERE id='$FETCH'" >/dev/null
  [ -n "$SNAP" ] && psql "DELETE FROM pages WHERE id='$SNAP'" >/dev/null
  [ -n "$SNAPOBJ" ] && psql "DELETE FROM objects WHERE id='$SNAPOBJ'" >/dev/null
  [ -n "$HTMLP" ] && psql "DELETE FROM pages WHERE id='$HTMLP'" >/dev/null
}
trap cleanup EXIT

curl -s -c /tmp/kh_crawl_ui_cj -o /dev/null -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"admin@kh.local","password":"change_me_admin"}'
AC=$(awk '/kh_csrf/{print $7}' /tmp/kh_crawl_ui_cj)
chk "login" "yes" "$([ -n "$AC" ] && echo yes)"
SPACE=$(curl -s -b /tmp/kh_crawl_ui_cj "$API/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
ADMIN_ID=$(psql "SELECT id FROM users WHERE email='admin@kh.local'")
[ -n "$SPACE" ] && [ -n "$ADMIN_ID" ] || { echo "取不到空间或用户"; exit 1; }

READY=$(psql "INSERT INTO pages (id, space_id, type, title, status, content, created_by, updated_by)
VALUES (gen_random_uuid(), '$SPACE', 'webclip', 'UI 剪藏夹具 KRZ9900', 'draft',
 '{\"schema\":\"webclip-v1\",\"url\":\"https://example.com/article\",\"finalUrl\":\"https://example.com/article\",
   \"status\":\"ready\",\"title\":\"UI 剪藏夹具 KRZ9900\",\"siteName\":\"example.com\",
   \"markdown\":\"# 抓取正文标题\n\n第一段：剪藏正文关键词 KRZ9900，用来验证阅读页渲染。\n\n第二段：来源与抓取时间在页头展示。\",
   \"fetchedAt\":\"2026-11-23T10:00:00.000Z\"}'::jsonb, '$ADMIN_ID', '$ADMIN_ID') RETURNING id")
FETCH=$(psql "INSERT INTO pages (id, space_id, type, title, status, content, created_by, updated_by)
VALUES (gen_random_uuid(), '$SPACE', 'webclip', 'https://pending.example/', 'draft',
 '{\"schema\":\"webclip-v1\",\"url\":\"https://pending.example/\",\"status\":\"fetching\",\"fetchedAt\":null,\"markdown\":\"\"}'::jsonb,
 '$ADMIN_ID', '$ADMIN_ID') RETURNING id")
SNAPOBJ=$(psql "INSERT INTO objects (id, sha256, mime, size, storage_key, kind, created_by)
VALUES (gen_random_uuid(), repeat('ab', 32), 'text/html', 855,
        'snapshots/ui-probe-' || gen_random_uuid() || '.html', 'snapshot', '$ADMIN_ID') RETURNING id")
SNAP=$(psql "INSERT INTO pages (id, space_id, type, title, status, content, created_by, updated_by)
VALUES (gen_random_uuid(), '$SPACE', 'webclip', 'UI 快照夹具 KRZ9901', 'draft',
 jsonb_build_object('schema','webclip-v1','url','https://example.com/snap','finalUrl','https://example.com/snap',
   'status','ready','title','UI 快照夹具 KRZ9901',
   'markdown', '# 快照页正文
第一段：含快照的剪藏页应出现下载入口。',
   'fetchedAt','2026-11-23T10:00:00.000Z',
   'snapshot', jsonb_build_object('objectId','$SNAPOBJ','sha256',repeat('ab',32),'bytes',855,'mime','text/html')),
 '$ADMIN_ID', '$ADMIN_ID') RETURNING id")
[ -n "$SNAP" ] && psql "INSERT INTO page_objects (page_id, object_id, role) VALUES ('$SNAP','$SNAPOBJ','snapshot')" >/dev/null
HTMLP=$(psql "INSERT INTO pages (id, space_id, type, title, status, content, created_by, updated_by)
VALUES (gen_random_uuid(), '$SPACE', 'webclip', 'UI 版式夹具 KRZ9902', 'draft',
 jsonb_build_object('schema','webclip-v1','url','https://example.com/layout','finalUrl','https://example.com/layout',
   'status','ready','title','UI 版式夹具 KRZ9902',
   'markdown','# 版式夹具\n\n正文关键词 KRZ9902。',
   'html','<h2>版式标题 KRZ9902</h2><table><thead><tr><th>型号</th><th>算力</th></tr></thead><tbody><tr><td>RK3588</td><td>6 TOPS</td></tr></tbody></table><p>图一：<img src=\"/pages/00000000-0000-4000-8000-000000000000/objects/00000000-0000-4000-8000-000000000001/preview\" alt=\"图一\" loading=\"lazy\"></p>',
   'images', jsonb_build_object('total',1,'downloaded',1),
   'fetchedAt','2026-11-23T10:00:00.000Z'),
 '$ADMIN_ID', '$ADMIN_ID') RETURNING id")
chk "fixtures" "yes" "$([ -n "$READY" ] && [ -n "$FETCH" ] && [ -n "$SNAP" ] && [ -n "$HTMLP" ] && echo yes)"

if "$NODE" tools/probe-crawl-ui.mjs "$WEB" "$API_UI" "$READY" "$FETCH" "$SNAP" "$HTMLP" >"$OUT/probe.json" 2>"$OUT/probe.err"; then
  chk "ui-probe" "pass" "pass"
else
  chk "ui-probe" "pass" "fail"
  tail -6 "$OUT/probe.err" | sed 's/^/  /'
fi
grep -q '"pass": true' "$OUT/probe.json" || { echo "  probe.json:"; sed -n '1,60p' "$OUT/probe.json" | sed 's/^/  /'; }
echo "RESULT pass=$pass fail=$fail artifacts=$OUT"
exit $fail