#!/usr/bin/env bash
# M1-B.4 上传中转冒烟：multipart→对象存储(fs)→sha256 去重→页面/任务→异步入库；含 Idempotency-Key。
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-fs}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_u_a_$RUN.txt   # admin
VJ=/tmp/kh_u_v_$RUN.txt   # viewer
rm -f "$AJ" "$VJ"
FP=/tmp/kh_u_md_$RUN.md
BP=/tmp/kh_u_bin_$RUN.bin
printf '# 上传链路测试\n\n本文用于验证 M1 上传中转：文件先经 API 校验权限与大小，再按内容哈希写入对象存储。\n\n## 去重\n\n同一份字节流重复上传只会有一条对象记录，页面各自独立，幂等键则让重复请求复用首次结果。\n' > "$FP"
head -c 256 /dev/urandom > "$BP"
LOCAL_SHA=$(sha256sum "$FP" | cut -d' ' -f1)
LOCAL_SIZE=$(stat -c%s "$FP")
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
jbool(){ echo "$1" | grep -o "\"$2\":$3" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
waitjob(){ # jobId want -> ST
  local id=$1 want=$2 i st
  for i in $(seq 1 "${3:-20}"); do
    st=$(psql "select status from ingestion_jobs where id='$id'")
    [ "$st" = "$want" ] && break
    sleep 3
  done
  ST=$st
}
# upload <jar> <csrf> <file> <spaceId> [desc] [idemkey] -> body ; sets CODE
upload(){
  local jar=$1 tok=$2 file=$3 sid=$4 desc=${5:-} idem=${6:-}
  local args=(-s -m 120 -w '\n%{http_code}' -b "$jar" -H "x-csrf-token: $tok" -F "file=@${file}" -F "spaceId=${sid}")
  [ -n "$desc" ] && args+=(-F "description=${desc}")
  [ -n "$idem" ] && args+=(-H "Idempotency-Key: ${idem}")
  local out; out=$(curl "${args[@]}" -X POST $BASE/uploads)
  CODE=${out##*$'\n'}
  BODY=${out%$'\n'*}
}

LOGU=smoke_u_api_$RUN.log
LOGUW=smoke_u_worker_$RUN.log
# 外部实例共用 kh-ingest 队列会让断言不可复现（B.9 后 Worker 会真的消费上传任务）：先硬拦。
if pgrep -f "node dist/worker-main.js" >/dev/null 2>&1 || pgrep -f "node dist/main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
node dist/main.js > "$LOGU" 2>&1 &
SRV=$!
node dist/worker-main.js > "$LOGUW" 2>&1 &
WRK=$!
trap 'kill $SRV $WRK 2>/dev/null; rm -f "$AJ" "$VJ" "$FP" "$BP"' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*5))s"
for i in $(seq 1 10); do grep -q "consuming" "$LOGUW" 2>/dev/null && break; sleep 2; done
echo "worker: $(grep -m1 consuming "$LOGUW" 2>/dev/null)"

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"UP $RUN\"}"); SID=$(jget "$SP" id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

# 1 上传文本文件
upload "$AJ" "$AC" "$FP" "$SID"
chk "upload-201" "201" "$CODE"
PID=$(jget "$BODY" pageId); OID=$(jget "$BODY" objectId); JID=$(jget "$BODY" jobId)
chk "upload-ids" "yes" "$([ -n "$PID$OID$JID" ] && echo yes)"
chk "upload-parsed-true" '"parsed":true' "$(jbool "$BODY" parsed true)"
echo "  body=$BODY"

# 2 对象行：sha256/size/mime/kind 与本地一致
DBSHA=$(psql "select sha256 from objects where id='$OID'")
chk "object-sha256" "$LOCAL_SHA" "$DBSHA"
DBSIZE=$(psql "select size from objects where id='$OID'")
chk "object-size" "$LOCAL_SIZE" "$DBSIZE"
DBKIND=$(psql "select kind from objects where id='$OID'")
chk "object-kind-source" "source" "$DBKIND"

# 3 字节确实落盘，且磁盘文件哈希与登记一致
SKEY=$(psql "select storage_key from objects where id='$OID'")
echo "  storageKey=$SKEY"
chk "fs-object-exists" "yes" "$([ -f "$STORAGE_FS_ROOT/$SKEY" ] && echo yes)"
chk "fs-object-sha256" "$LOCAL_SHA" "$(sha256sum "$STORAGE_FS_ROOT/$SKEY" 2>/dev/null | cut -d' ' -f1)"

# 4 页面与关联
DBTYPE=$(psql "select type from pages where id='$PID'")
chk "page-type-file" "file" "$DBTYPE"
DBROLE=$(psql "select role from page_objects where page_id='$PID' and object_id='$OID'")
chk "page-object-role" "source" "$DBROLE"
DBJOB=$(psql "select kind from ingestion_jobs where id='$JID'")
chk "job-kind-upload" "upload" "$DBJOB"

# 5 异步索引：任务转 ready，块落库且维度 1024
st=""
for i in $(seq 1 24); do st=$(psql "select status from ingestion_jobs where id='$JID'"); [ "$st" = "ready" ] && break; sleep 3; done
chk "job-ready" "ready" "$st"
CHUNKS=$(psql "select count(*) from chunks where page_id='$PID'")
chk "chunks-created" "yes" "$([ "${CHUNKS:-0}" -gt 0 ] && echo yes)"; echo "  chunks=$CHUNKS"
DIMS=$(psql "select distinct vector_dims(embedding) from chunks where page_id='$PID'")
chk "vector-dim-1024" "1024" "$DIMS"
TSV=$(psql "select count(*) from chunks where page_id='$PID' and tsv @@ to_tsquery('jiebacfg','对象存储')")
chk "jieba-tsv-match" "yes" "$([ "${TSV:-0}" -gt 0 ] && echo yes)"

# 6 同字节再传（无幂等键）：对象复用不新增行，页面各自新建
OBJS_BEFORE=$(psql "select count(*) from objects where sha256='$LOCAL_SHA'")
upload "$AJ" "$AC" "$FP" "$SID"
PID2=$(jget "$BODY" pageId)
chk "reupload-201" "201" "$CODE"
chk "reupload-deduped" '"deduped":true' "$(jbool "$BODY" deduped true)"
OBJS_AFTER=$(psql "select count(*) from objects where sha256='$LOCAL_SHA'")
chk "dedup-single-object" "$OBJS_BEFORE" "$OBJS_AFTER"
chk "dedup-new-page" "yes" "$([ -n "$PID2" ] && [ "$PID2" != "$PID" ] && echo yes)"

# 7 同一 Idempotency-Key 重复请求：复用首次结果，页面数不变
KEY="idem-$RUN-0001"
BEFORE=$(psql "select count(*) from pages where space_id='$SID'")
upload "$AJ" "$AC" "$FP" "$SID" "" "$KEY"; IPA=$(jget "$BODY" pageId)
upload "$AJ" "$AC" "$FP" "$SID" "" "$KEY"; IPB=$(jget "$BODY" pageId)
chk "idem-same-page" "$IPA" "$IPB"
chk "idem-deduped" '"deduped":true' "$(jbool "$BODY" deduped true)"
AFTER=$(psql "select count(*) from pages where space_id='$SID'")
# 两次同键请求只应新增 1 个页面（第二次复用首次结果，不再建页）
chk "idem-single-page-for-pair" "$((BEFORE + 1))" "$AFTER"

# 8 未知二进制：缺 description 400；补齐后 Worker 认领但无解析器 → 描述检索入库（F-11）
upload "$AJ" "$AC" "$BP" "$SID"
chk "binary-no-desc-400" "400" "$CODE"
upload "$AJ" "$AC" "$BP" "$SID" "随机字节样本，仅用于验证未知类型的登记链路"
chk "binary-with-desc-201" "201" "$CODE"
chk "binary-parsed-false" '"parsed":false' "$(jbool "$BODY" parsed false)"
BPID=$(jget "$BODY" pageId); BJID=$(jget "$BODY" jobId)
chk "binary-parser-tag" "description-only" "$(psql "select parser from ingestion_jobs where id='$BJID'")"
waitjob "$BJID" ready 20
chk "binary-job-ready" "ready" "$ST"
chk "binary-desc-chunk" "1" "$(psql "select count(*) from chunks where page_id='$BPID'")"
chk "binary-desc-meta" "1" "$(psql "select count(*) from chunks where page_id='$BPID' and text like '%文件名%' and text like '%随机字节样本%'")"
chk "binary-desc-jieba-hit" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$BPID' and tsv @@ to_tsquery('jiebacfg','字节')")" -gt 0 ] && echo yes)"
chk "binary-anchor-empty" "1" "$(psql "select count(*) from chunks where page_id='$BPID' and anchor='{}'")"
chk "binary-stays-unparsed" "false" "$(psql "select coalesce((content->>'parsed')::text,'false') from pages where id='$BPID'")"
chk "binary-embedding-real" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$BPID' and embedding is not null")" -gt 0 ] && echo yes)"
BBOBJS=$(psql "select storage_key from objects where id='$(jget "$BODY" objectId)'")
chk "binary-bytes-on-fs" "yes" "$([ -f "$STORAGE_FS_ROOT/$BBOBJS" ] && echo yes)"

# 9 权限：viewer 上传 403；缺 CSRF 403
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"v$RUN@kh.local\",\"role\":\"viewer\",\"spaceId\":\"$SID\"}")
TOK=$(jget "$INV" token)
curl -s -c "$VJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"v$RUN@kh.local\",\"password\":\"Viewer12345\"}"
VC=$(csrf "$VJ")
upload "$VJ" "$VC" "$FP" "$SID"
chk "viewer-upload-403" "403" "$CODE"
upload "$AJ" "" "$FP" "$SID"
chk "upload-no-csrf-403" "403" "$CODE"

# 10 空文件 400
EP=/tmp/kh_u_empty_$RUN.txt; : > "$EP"
upload "$AJ" "$AC" "$EP" "$SID"; rm -f "$EP"
chk "empty-file-400" "400" "$CODE"

# 11 C.0 验收：非成员凭页面例外可见（6.6 单一谓词）；归档空间优先级高于系统管理员豁免
# 邀请必带 spaceId，这里用独立空间放人，使其对 SID 保持"非成员"。
SP2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"UPX $RUN\"}"); SID2=$(jget "$SP2" id)
INV2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"x$RUN@kh.local\",\"role\":\"viewer\",\"spaceId\":\"$SID2\"}")
TOK2=$(jget "$INV2" token)
XJ=/tmp/kh_u_x_$RUN.txt; rm -f "$XJ"
curl -s -c "$XJ" -o /dev/null -X POST $BASE/invites/$TOK2/accept -H 'Content-Type: application/json' -d "{\"email\":\"x$RUN@kh.local\",\"password\":\"Viewer12345\"}"
XC=$(csrf "$XJ")
XID=$(psql "select id from users where email='x$RUN@kh.local'")
RX=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"例外页 $RUN\",\"content\":{\"markdown\":\"# 例外可见性\\n\\n仅凭页面例外可见。\"}}")
RID=$(jget "$RX" id)
code_of(){ echo "$1" | sed -n '$p'; }
# 未授权前：非成员看不到根页面
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/spaces/$SID/pages")
chk "acl-before-tree-empty" "[]" "$(echo "$OUT" | head -1)"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/pages/$RID")
chk "acl-before-get-404" "404" "$(code_of "$OUT")"
# 授予 viewer 例外
SET=$(curl -s -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$RID/acl -d "{\"userId\":\"$XID\",\"level\":\"viewer\"}")
chk "acl-set-ok" "200" "$(code_of "$SET")"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/spaces/$SID/pages")
chk "acl-tree-includes-exception" "yes" "$(echo "$OUT" | grep -q "$RID" && echo yes)"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/pages/$RID")
chk "acl-get-200" "200" "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/pages/$RID/acl")
chk "acl-list-forbidden" "403" "$(code_of "$OUT")"
# 归档空间：成员/例外/系统管理员一律不可见（归档检查先于 sysadmin 豁免）
ARC=$(curl -s -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID -d '{"status":"archived"}')
chk "space-archived" "200" "$(code_of "$ARC")"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/spaces/$SID/pages")
chk "archived-exception-tree-empty" "[]" "$(echo "$OUT" | head -1)"
OUT=$(curl -s -w '\n%{http_code}' -b "$XJ" "$BASE/pages/$RID")
chk "archived-exception-get-404" "404" "$(code_of "$OUT")"
OUT=$(curl -s -w '\n%{http_code}' -b "$AJ" "$BASE/spaces/$SID/pages")
chk "archived-sysadmin-tree-empty" "[]" "$(echo "$OUT" | head -1)"
OUT=$(curl -s -w '\n%{http_code}' -b "$AJ" "$BASE/pages/$RID")
chk "archived-sysadmin-get-404" "404" "$(code_of "$OUT")"
curl -s -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID -d '{"status":"active"}'
rm -f "$XJ"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
