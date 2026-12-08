#!/usr/bin/env bash
# M1-B.9 冒烟：真实二进制上传 → 解析 Worker 抽取 → 索引 → 页码锚点 → 下载/预览。
# 样本由 tools/parser/make_fixtures.py 现场生成，不把二进制放进 git。
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_x_a_$RUN.txt; EJ=/tmp/kh_x_e_$RUN.txt
LOGA=smoke_x_api_$RUN.log; LOGW=smoke_x_w_$RUN.log
FX=/tmp/kh_x_fx_$RUN
rm -f "$AJ" "$EJ"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
# C.0：模型门禁从 DB 解析；按注入的 EMBED_* 复位 Provider/全局路由（也清掉上轮 disabled 残留）。
set_embed(){ # $1 baseUrl $2 model
  psql "INSERT INTO model_providers (id,name,kind,base_url,models,enabled)
        VALUES ('01900000-0000-7000-8000-00000000e001','local-embed','embedding','$1','[\"$2\"]'::jsonb,true)
        ON CONFLICT (name) DO UPDATE SET kind='embedding', base_url=excluded.base_url, models=excluded.models, enabled=true" >/dev/null
  psql "INSERT INTO model_routes (id,scope_type,scope_id,purpose,provider_id,model)
        SELECT '01900000-0000-7000-8000-00000000e002','global','','embedding',id,'$2' FROM model_providers WHERE name='local-embed'
        ON CONFLICT (scope_type,scope_id,purpose) DO UPDATE SET provider_id=excluded.provider_id, model=excluded.model" >/dev/null
}
set_embed "$EMBED_BASE_URL" "$EMBED_MODEL"
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
waitstatus(){ # pageId want iters -> ST
  local p=$1 want=$2 n=${3:-20} i st
  for i in $(seq 1 "$n"); do
    st=$(psql "select status from ingestion_jobs where page_id='$p' order by created_at desc, id desc limit 1")
    [ "$st" = "$want" ] && break
    sleep 3
  done
  ST=$st
}
up(){ # jar csrf file mime space desc -> CODE BODY
  local -a extra=()
  [ -n "${6:-}" ] && extra=(-F "description=$6")
  curl -s -m 120 -w '\n%{http_code}' -b "$1" -H "x-csrf-token: $2" -X POST $BASE/uploads \
    -F "spaceId=$5" -F "file=@$3;type=$4" "${extra[@]}" > /tmp/kh_x_up_$RUN.txt 2>&1
  BODY="$(sed '$d' /tmp/kh_x_up_$RUN.txt)"; CODE="$(tail -n1 /tmp/kh_x_up_$RUN.txt)"
}

# 外部实例会共用 kh-ingest 队列，使断言不可复现：先硬拦。
if pgrep -f "node dist/worker-main.js" >/dev/null 2>&1 || pgrep -f "node dist/main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
if [ ! -x ../../.venv-parser/bin/python ]; then
  echo "ABORT: 缺少解析器环境，先执行 tools/parser/requirements.txt 的安装说明"; exit 2
fi

../../.venv-parser/bin/python ../../tools/parser/make_fixtures.py "$FX" > /tmp/kh_x_fx_$RUN.txt 2>&1
chk fixtures-generated 0 $?
node dist/main.js > "$LOGA" 2>&1 &
SRV=$!
EMBED_BASE_URL="$EMBED_BASE_URL" node dist/worker-main.js > "$LOGW" 2>&1 &
WPID=$!
trap 'kill $SRV $WPID 2>/dev/null; rm -f "$AJ" "$EJ" /tmp/kh_x_up_$RUN.txt' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*5))s"
for i in $(seq 1 15); do grep -q "consuming" "$LOGW" 2>/dev/null && break; sleep 2; done
echo "  worker: $(grep -m1 consuming "$LOGW")"

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"PARSE $RUN\"}"); SID=$(jget "$SP" id)

# 1 PDF：正文可检索 + 页码锚点（第 3/5 页各埋唯一词，只有真锚点才能同时成立）
up "$AJ" "$AC" "$FX/doc.pdf" application/pdf "$SID"
chk pdf-201 "201" "$CODE"
PDF=$(jget "$BODY" pageId); POBJ=$(jget "$BODY" objectId)
waitstatus "$PDF" ready 40
chk "pdf-job-ready" "ready" "$ST"
chk "pdf-parser-recorded" "pypdfium2" "$(psql "select parser from ingestion_jobs where page_id='$PDF' order by created_at desc limit 1")"
chk "pdf-content-parsed" "true" "$(psql "select content->>'parsed' from pages where id='$PDF'")"
PCHUNKS=$(psql "select count(*) from chunks where page_id='$PDF'")
chk "pdf-chunks" "yes" "$([ "${PCHUNKS:-0}" -ge 5 ] && echo yes)"
chk "pdf-page5-anchor" "5" "$(psql "select anchor->>'pageNo' from chunks where page_id='$PDF' and text like '%紫贝钙片%' limit 1")"
chk "pdf-page3-anchor" "3" "$(psql "select anchor->>'pageNo' from chunks where page_id='$PDF' and text like '%青橙试纸%' limit 1")"
chk "pdf-anchor-paragraph" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$PDF' and anchor->>'paragraphIndex' is not null")" -gt 0 ] && echo yes)"
chk "pdf-jieba-hit" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$PDF' and tsv @@ to_tsquery('jiebacfg','解析管道')")" -gt 0 ] && echo yes)"
chk "pdf-warning-none" "[]" "$(psql "select content->'parse'->>'warnings' from pages where id='$PDF'")"

# 2 DOCX：标题层级进 heading_path，正文可检索，无页概念
up "$AJ" "$AC" "$FX/note.docx" application/vnd.openxmlformats-officedocument.wordprocessingml.document "$SID"
chk "docx-201" "201" "$CODE"
DOCX=$(jget "$BODY" pageId)
waitstatus "$DOCX" ready 40
chk "docx-job-ready" "ready" "$ST"
chk "docx-parser" "python-docx" "$(psql "select parser from ingestion_jobs where page_id='$DOCX' order by created_at desc limit 1")"
chk "docx-heading-path" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$DOCX' and heading_path like '%校音流程%'")" -gt 0 ] && echo yes)"
chk "docx-body-hit" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$DOCX' and text like '%弦乐校音%'")" -gt 0 ] && echo yes)"
chk "docx-table-hit" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$DOCX' and text like '%329.6%'")" -gt 0 ] && echo yes)"
chk "docx-no-page-anchor" "0" "$(psql "select count(*) from chunks where page_id='$DOCX' and anchor ? 'pageNo'")"

# 3 PPTX：按幻灯片锚点
up "$AJ" "$AC" "$FX/deck.pptx" application/vnd.openxmlformats-officedocument.presentationml.presentation "$SID"
PPTX=$(jget "$BODY" pageId)
waitstatus "$PPTX" ready 40
chk "pptx-job-ready" "ready" "$ST"
chk "pptx-slide-anchor" "2" "$(psql "select anchor->>'pageNo' from chunks where page_id='$PPTX' and text like '%陀螺平衡%' limit 1")"

# 4 加密 PDF：终端错误落 failed，不消耗 4 次重试，正文不得入索引
up "$AJ" "$AC" "$FX/enc.pdf" application/pdf "$SID" "加密样本文档"
ENC=$(jget "$BODY" pageId)
waitstatus "$ENC" failed 40
chk "enc-job-failed" "failed" "$ST"
chk "enc-error-code" "PASSWORD_PROTECTED" "$(psql "select error_code from ingestion_jobs where page_id='$ENC' order by created_at desc limit 1")"
chk "enc-attempts-bounded" "yes" "$([ "$(psql "select attempts from ingestion_jobs where page_id='$ENC' order by created_at desc limit 1")" -le 2 ] && echo yes)"
chk "enc-not-indexed" "0" "$(psql "select count(*) from chunks where page_id='$ENC'")"

# 5 扫描件（无文本层）：OCR_NEEDED 只做告警，页面按描述可检索（F-11）
up "$AJ" "$AC" "$FX/scan.pdf" application/pdf "$SID" "手写会议清单扫描件"
SCAN=$(jget "$BODY" pageId)
waitstatus "$SCAN" ready 40
chk "scan-job-ready" "ready" "$ST"
chk "scan-warning" "t" "$(psql "select (content->'parse'->'warnings') @> '[\"OCR_NEEDED\"]'::jsonb from pages where id='$SCAN'")"
SCANJ=$(psql "select error_code from ingestion_jobs where page_id='$SCAN' order by created_at desc limit 1")
chk "scan-no-error-code" "" "$SCANJ"
chk "scan-desc-hit" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$SCAN' and tsv @@ to_tsquery('jiebacfg','手写')")" -gt 0 ] && echo yes)"

# 6 下载与预览：逐次鉴权、字节与本地一致、非法预览类型 415
curl -s -m 60 -b "$AJ" -o /tmp/kh_x_dl_$RUN.bin -w '%{http_code}' "$BASE/pages/$PDF/objects/$POBJ/download" > /tmp/kh_x_dlcode_$RUN.txt
chk "download-200" "200" "$(cat /tmp/kh_x_dlcode_$RUN.txt)"
LOCAL_SHA=$(sha256sum "$FX/doc.pdf" | cut -d" " -f1)
DL_SHA=$(sha256sum /tmp/kh_x_dl_$RUN.bin | cut -d" " -f1)
chk "download-bytes-sha" "$LOCAL_SHA" "$DL_SHA"
HDRS=$(curl -s -m 60 -D - -o /dev/null -b "$AJ" "$BASE/pages/$PDF/objects/$POBJ/download")
chk "download-disposition" "yes" "$(echo "$HDRS" | grep -qi 'filename\*=UTF-8'"'"'' && echo yes)"
chk "download-no-store" "yes" "$(echo "$HDRS" | grep -qi 'cache-control: no-store' && echo yes)"
PRE=$(curl -s -m 60 -D - -o /dev/null -b "$AJ" "$BASE/pages/$PDF/objects/$POBJ/preview")
chk "preview-pdf-200" "200" "$(echo "$PRE" | head -1 | sed 's|.*HTTP/1.1 \([0-9]*\).*|\1|')"
chk "preview-pdf-inline" "yes" "$(echo "$PRE" | grep -qi 'content-disposition: inline' && echo yes)"
DOBJ=$(psql "select object_id from page_objects where page_id='$DOCX' limit 1")
PV2=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$AJ" "$BASE/pages/$DOCX/objects/$DOBJ/preview")
chk "preview-docx-415" "415" "$PV2"

# 7 越权与越界：拿别的页的 objectId → 404；页级 none 例外后 → 404
FORBID=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$AJ" "$BASE/pages/$PDF/objects/$DOBJ/download")
chk "cross-page-object-404" "404" "$FORBID"
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"x$RUN@kh.local\",\"role\":\"editor\",\"spaceId\":\"$SID\"}")
TOK=$(jget "$INV" token)
curl -s -c "$EJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"x$RUN@kh.local\",\"password\":\"Passw0rd12345\"}"
ECS=$(csrf "$EJ")
EID=$(psql "select id from users where email='x$RUN@kh.local'")
chk "invited-editor-exists" "yes" "$([ -n "$EID" ] && echo yes)"
ACLOK=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$PDF/acl -d "{\"userId\":\"$EID\",\"level\":\"none\"}")
chk "acl-none-set-200" "200" "$ACLOK"
chk "acl-none-row" "none" "$(psql "select level from page_acl where page_id='$PDF' and user_id='$EID'")"
EC404=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$EJ" "$BASE/pages/$PDF/objects/$POBJ/download")
chk "acl-none-download-404" "404" "$EC404"
curl -s -m 30 -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$PDF/acl -d "{\"userId\":\"$EID\",\"level\":\"viewer\"}"
EC200=$(curl -s -m 60 -o /dev/null -w '%{http_code}' -b "$EJ" "$BASE/pages/$PDF/objects/$POBJ/download")
chk "acl-viewer-download-200" "200" "$EC200"

# 8 文件页不接受正文改写（会丢 storageKey/parsed 契约），但可改名
PUT=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$PDF/content -d '{"markdown":"# 覆盖测试"}')
chk "file-page-content-409" "409" "$PUT"
TITLE=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/pages/$PDF -d '{"title":"改名的PDF"}')
chk "file-page-patch-200" "200" "$TITLE"

# 9 重建：抽取结果已持久化，重建不重复解析且页码锚点保持
BEFORE=$(psql "select index_version from pages where id='$PDF'")
curl -s -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/admin/pages/$PDF/rebuild-index -d '{"scope":"page"}' > /dev/null
waitstatus "$PDF" ready 40
chk "rebuild-ready" "ready" "$ST"
AFTER=$(psql "select index_version from pages where id='$PDF'")
chk "rebuild-version-flipped" "yes" "$([ "${AFTER:-0}" -gt "${BEFORE:-0}" ] && echo yes)"
chk "rebuild-anchor-kept" "5" "$(psql "select anchor->>'pageNo' from chunks where page_id='$PDF' and text like '%紫贝钙片%' limit 1")"
chk "rebuild-single-live-version" "0" "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$PDF' and c.index_version <> p.index_version")"

# 10 同字节再上传：对象行复用，新页仍需可解析检索
up "$AJ" "$AC" "$FX/doc.pdf" application/pdf "$SID"
chk "reupload-deduped" "yes" "$(echo "$BODY" | grep -q '"deduped":true' && echo yes)"
PDF2=$(jget "$BODY" pageId)
waitstatus "$PDF2" ready 40
chk "reupload-ready" "ready" "$ST"
chk "reupload-object-count" "1" "$(psql "select count(*) from objects where storage_key=(select storage_key from objects where id='$POBJ')")"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
