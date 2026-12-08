#!/usr/bin/env bash
# M1-B.7/B.8 冒烟：重建索引（page/space/all、换嵌入模型、任务可见性与权限）+ 嵌入不可用 paused 自动续跑 + 取消。
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
BASE="http://127.0.0.1:$PORT"
DEAD_EMBED="http://127.0.0.1:18099/v1"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_r_a_$RUN.txt; EJ=/tmp/kh_r_e_$RUN.txt; SJ=/tmp/kh_r_s_$RUN.txt
LOGA=smoke_r_api_$RUN.log; LOG1=smoke_r_w1_$RUN.log; LOG2=smoke_r_w2_$RUN.log
rm -f "$AJ" "$EJ" "$SJ"
pass=0; fail=0; WPIDS=""
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
# 外部实例会共用 kh-ingest 队列与 4010 端口，把 paused/cancel 断言打成不可复现，故先硬拦。
if pgrep -f "node dist/worker-main.js" >/dev/null 2>&1 || pgrep -f "node dist/main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑，会污染队列消费："; pgrep -af "node dist/(worker-main|main).js"; exit 2
fi
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
# C.0：门禁从 DB 解析；用 set_embed 切换全局嵌入路由来模拟"服务不可用/恢复"，
# 不再靠进程级 EMBED_BASE_URL（门禁只读路由，env 不再生效）。
set_embed(){ # $1 baseUrl $2 model
  psql "INSERT INTO model_providers (id,name,kind,base_url,models,enabled)
        VALUES ('01900000-0000-7000-8000-00000000e001','local-embed','embedding','$1','[\"$2\"]'::jsonb,true)
        ON CONFLICT (name) DO UPDATE SET kind='embedding', base_url=excluded.base_url, models=excluded.models, enabled=true" >/dev/null
  psql "INSERT INTO model_routes (id,scope_type,scope_id,purpose,provider_id,model)
        SELECT '01900000-0000-7000-8000-00000000e002','global','','embedding',id,'$2' FROM model_providers WHERE name='local-embed'
        ON CONFLICT (scope_type,scope_id,purpose) DO UPDATE SET provider_id=excluded.provider_id, model=excluded.model" >/dev/null
}
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
jnum(){ echo "$1" | sed -n "s/.*\"$2\":\([0-9]*\).*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
adminid(){ curl -s -b "$1" $BASE/auth/me | sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p'; }
waitstatus(){ # pageId want timeout_iters -> sets ST
  local p=$1 want=$2 n=${3:-20} i st
  for i in $(seq 1 "$n"); do
    st=$(psql "select status from ingestion_jobs where page_id='$p' order by created_at desc, id desc limit 1")
    [ "$st" = "$want" ] && break
    sleep 3
  done
  ST=$st
}
startworker(){ # logfile embedurl expect_embed_baseurl -> sets WPID
  EMBED_BASE_URL="$2" node dist/worker-main.js > "$1" 2>&1 &
  WPID=$!; WPIDS="$WPIDS $WPID"
  for i in $(seq 1 15); do grep -q "consuming" "$1" 2>/dev/null && break; sleep 2; done
  if ! grep -q "embed=$3" "$1" 2>/dev/null; then
    echo "ABORT: worker $1 的嵌入端点不是 $3：$(grep -m1 consuming "$1")"; exit 2
  fi
}

node dist/main.js > "$LOGA" 2>&1 &
SRV=$!
set_embed "$DEAD_EMBED" "$EMBED_MODEL"
startworker "$LOG1" "$DEAD_EMBED" "$DEAD_EMBED"
trap 'kill $SRV $WPIDS 2>/dev/null; psql "update model_providers set enabled=true where name='"'"'local-embed'"'"'" >/dev/null 2>&1; rm -f "$AJ" "$EJ" "$SJ"' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*5))s api=$LOGA worker1=$LOG1"
echo "  worker1: $(grep -m1 consuming "$LOG1")"

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ"); AID=$(adminid "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"RBD $RUN\"}"); SID=$(jget "$SP" id)

# 停嵌入期间写笔记：应落 paused 且不计入失败
MD='# 重建冒烟\n\n嵌入服务不可用时任务应进入 paused，恢复后由 Worker 自动续跑，无需人工重放。'
N1=$(curl -s -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"paused-note\",\"content\":{\"markdown\":\"$(echo -e "$MD" | sed ':a;N;$!ba;s/\n/\\n/g')\"}}")
P1=$(jget "$N1" id)
waitstatus "$P1" paused 25
chk "embed-down-paused" "paused" "$ST"
chk "paused-error-code" "EMBEDDING_UNAVAILABLE" "$(psql "select error_code from ingestion_jobs where page_id='$P1' order by created_at desc limit 1")"
chk "paused-no-chunks" "0" "$(psql "select count(*) from chunks where page_id='$P1'")"
echo "  diag P1 jobs: $(psql "select string_agg(kind||':'||status||':'||coalesce(error_code,'-'), ' ') from ingestion_jobs where page_id='$P1'")"
echo "  diag w1 fails: $(grep -c 'FAILED\|paused' "$LOG1")"

# 取消 paused 任务：恢复后也不得被重放
J1=$(psql "select id from ingestion_jobs where page_id='$P1' order by created_at desc, id desc limit 1")
CODE=$(curl -s -o /tmp/kh_r_cancel_$RUN.json -w "%{http_code}" -m 30 -b "$AJ" -H "x-csrf-token: $AC" -X POST $BASE/jobs/$J1/cancel)
chk "cancel-paused-200" "200" "$CODE"

# 换成真实嵌入：Worker 重启后对账应把剩余 paused 自动续跑
kill $WPID 2>/dev/null; sleep 2
set_embed "$EMBED_BASE_URL" "$EMBED_MODEL"
startworker "$LOG2" "$EMBED_BASE_URL" "$EMBED_BASE_URL"
echo "  worker2: $(grep -m1 consuming "$LOG2")"
N2=$(curl -s -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"resume-note\",\"content\":{\"markdown\":\"# 自动续跑\\n\\n这条笔记在嵌入服务恢复后由对账任务重新入队并完成索引。\"}}")
P2=$(jget "$N2" id)
waitstatus "$P2" ready 30
chk "resume-auto-ready" "ready" "$ST"
chk "resume-chunks" "yes" "$([ "$(psql "select count(*) from chunks where page_id='$P2'")" -gt 0 ] && echo yes)"
# 被取消的任务不复活
sleep 8
chk "cancelled-stays-cancelled" "cancelled" "$(psql "select status from ingestion_jobs where id='$J1'")"
chk "cancelled-no-chunks" "0" "$(psql "select count(*) from chunks where page_id='$P1'")"

# 重建：单页换嵌入模型，旧版本继续服务直到完成翻转
BEFORE=$(psql "select index_version from pages where id='$P2'")
CODE=$(curl -s -o /tmp/kh_r_rb1_$RUN.json -w "%{http_code}" -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/admin/pages/$P2/rebuild-index -d '{"scope":"page","embedModel":"alt-embed-v2"}')
chk "rebuild-page-201" "201" "$CODE"
waitstatus "$P2" ready 30
chk "rebuild-ready" "ready" "$ST"
AFTER=$(psql "select index_version from pages where id='$P2'")
chk "rebuild-version-flipped" "yes" "$([ "${AFTER:-0}" -gt "${BEFORE:-0}" ] && echo yes)"
chk "rebuild-model-swapped" "alt-embed-v2" "$(psql "select distinct embed_model from chunks where page_id='$P2'")"
chk "rebuild-single-live-version" "0" "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$P2' and c.index_version <> p.index_version")"
chk "rebuild-kind-recorded" "rebuild" "$(psql "select kind from ingestion_jobs where page_id='$P2' order by created_at desc, id desc limit 1")"
chk "rebuild-dim-still-1024" "1024" "$(psql "select distinct vector_dims(embedding) from chunks where page_id='$P2'")"

# 空间级重建 + 任务列表可见性
CODE=$(curl -s -o /tmp/kh_r_rb2_$RUN.json -w "%{http_code}" -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/admin/index/rebuild -d "{\"scope\":\"space\",\"spaceId\":\"$SID\"}")
chk "rebuild-space-201" "201" "$CODE"
BODY=$(cat /tmp/kh_r_rb2_$RUN.json)
chk "rebuild-space-count" "2" "$(jnum "$BODY" pages)"
for i in $(seq 1 30); do
  pend=$(psql "select count(*) from ingestion_jobs j join pages p on p.id=j.page_id where p.space_id='$SID' and j.kind='rebuild' and j.status in ('queued','indexing','embedding','paused')")
  [ "${pend:-0}" = "0" ] && break; sleep 3
done
chk "rebuild-space-settled" "0" "$pend"
LIST=$(curl -s -m 30 -b "$AJ" "$BASE/jobs?status=ready&limit=5")
chk "jobs-list-ok" "yes" "$(echo "$LIST" | grep -q '"items":\[' && echo yes)"
JOBID=$(jget "$LIST" id)
CODE=$(curl -s -o /tmp/kh_r_detail_$RUN.json -w "%{http_code}" -m 30 -b "$AJ" "$BASE/jobs/$JOBID")
chk "jobs-detail-200" "200" "$CODE"

# 权限：editor 不能重建（空间级），viewer 不能看任务
for ROLE in editor viewer; do
  JAR=$EJ; [ "$ROLE" = viewer ] && JAR=$SJ
  INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"$ROLE$RUN@kh.local\",\"role\":\"$ROLE\",\"spaceId\":\"$SID\"}")
  TOK=$(jget "$INV" token)
  curl -s -c "$JAR" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"$ROLE$RUN@kh.local\",\"password\":\"Passw0rd12345\"}"
done
EC=$(csrf "$EJ")
CODE=$(curl -s -o /dev/null -w "%{http_code}" -m 30 -b "$EJ" -H "x-csrf-token: $EC" -H 'Content-Type: application/json' -X POST $BASE/admin/index/rebuild -d "{\"scope\":\"space\",\"spaceId\":\"$SID\"}")
chk "editor-rebuild-403" "403" "$CODE"
CODE=$(curl -s -o /dev/null -w "%{http_code}" -m 30 -b "$SJ" "$BASE/jobs")
chk "member-jobs-200" "200" "$CODE"

# 跨空间隔离：只属于另一个空间的用户看不到本空间任务
SP2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"RBD2 $RUN\"}"); SID2=$(jget "$SP2" id)
NJ=/tmp/kh_r_n_$RUN.txt
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"n$RUN@kh.local\",\"role\":\"editor\",\"spaceId\":\"$SID2\"}")
TOK=$(jget "$INV" token)
curl -s -c "$NJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"n$RUN@kh.local\",\"password\":\"Passw0rd12345\"}"
OTHER=$(curl -s -m 30 -b "$NJ" "$BASE/jobs?limit=100")
chk "cross-space-jobs-hidden" "yes" "$(echo "$OTHER" | grep -q "$P1\|$P2" && echo no || echo yes)"
rm -f "$NJ"

# 全量重建需要系统管理员
CODE=$(curl -s -o /dev/null -w "%{http_code}" -m 60 -b "$EJ" -H "x-csrf-token: $EC" -H 'Content-Type: application/json' -X POST $BASE/admin/index/rebuild -d '{"scope":"all"}')
chk "nonadmin-rebuild-all-403" "403" "$CODE"
CODE=$(curl -s -o /tmp/kh_r_rb3_$RUN.json -w "%{http_code}" -m 120 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/admin/index/rebuild -d '{"scope":"all"}')
chk "admin-rebuild-all-201" "201" "$CODE"
ALL=$(jnum "$(cat /tmp/kh_r_rb3_$RUN.json)" pages)
echo "  all-scope pages=$ALL"
chk "rebuild-all-covers-space" "yes" "$([ "${ALL:-0}" -ge 2 ] && echo yes)"
# 全量重建排队完成后：不再存在活跃 rebuild 任务，且每页只剩一个活版本
for i in $(seq 1 60); do
  pending=$(psql "select count(*) from ingestion_jobs where kind='rebuild' and status in ('queued','parsing','chunking','embedding','indexing','paused')")
  [ "${pending:-0}" = "0" ] && break; sleep 3
done
chk "rebuild-all-settled" "0" "$pending"
mixed=$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.index_version <> p.index_version")
chk "rebuild-all-single-live-version" "0" "$mixed"

# C.0 门禁（N5/N8/N13）：运行期停用 Provider → 每次尝试都查库看不到 enabled，
# 重试耗尽后落 failed 且 errorCode 为门禁码；embedding 不可用（网络/5xx）才走 paused。
psql "update model_providers set enabled=false where name='local-embed'" >/dev/null
N9=$(curl -s -m 60 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"gate-disabled\",\"content\":{\"markdown\":\"# 门禁\\n\\nProvider 停用时不得静默回落 env 端点。\"}}")
P9=$(jget "$N9" id)
st=""
for i in $(seq 1 70); do
  st=$(psql "select status from ingestion_jobs where page_id='$P9'::uuid order by created_at desc, id desc limit 1")
  [ "$st" = "failed" ] && break; sleep 3
done
chk "gate-disabled-failed" "failed" "$st"
chk "gate-disabled-code" "MODEL_PROVIDER_DISABLED" "$(psql "select error_code from ingestion_jobs where page_id='$P9'::uuid order by created_at desc, id desc limit 1")"
chk "gate-disabled-no-chunks" "0" "$(psql "select count(*) from chunks where page_id='$P9'::uuid")"
psql "update model_providers set enabled=true where name='local-embed'" >/dev/null

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
