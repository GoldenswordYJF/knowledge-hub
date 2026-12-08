#!/usr/bin/env bash
# M1-C.1 检索冒烟：API 级（权限/软删/分页/降级）+ kh_perf 50k（HNSW 计划/召回/补取）。
# 运行：bash smoke-c1.sh            # API 级 + kh_perf（首次建库较慢）
#       PERF=0 bash smoke-c1.sh     # 只跑 API 级
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
# 降级用例要求「无嵌入可用」：显式置空以关闭 8082 备用路（未设置时会由 8081 派生）。
export EMBED_FALLBACK_URL="${EMBED_FALLBACK_URL-}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_c1_a_$RUN.txt; XJ=/tmp/kh_c1_x_$RUN.txt
rm -f "$AJ" "$XJ"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
psqlp(){ docker exec kh-pg psql -q -U kh -d kh_perf -tAc "$1" 2>/dev/null | tr -d '\r'; }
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
code_of(){ echo "$1" | sed -n '$p'; }
# search <jar> <q> [extra] -> BODY/CODE
search(){ local jar=$1 q=$2 extra=${3:-}; local out
  out=$(curl -s -m 20 -w '\n%{http_code}' -b "$jar" -G "$BASE/search" --data-urlencode "q=$q" $extra)
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}
wait_index(){ local pid=$1 i; for i in $(seq 1 40); do
  [ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$pid' and c.index_version=p.index_version")" -gt 0 ] && break; sleep 3; done; }

LOGU=smoke_c1_api_$RUN.log; LOGW=smoke_c1_worker_$RUN.log
if pgrep -f "node dist/worker-main.js" >/dev/null 2>&1 || pgrep -f "node dist/main.js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑：$(pgrep -af 'node dist/(worker-main|main).js')"; exit 2
fi
node dist/main.js > "$LOGU" 2>&1 & SRV=$!
node dist/worker-main.js > "$LOGW" 2>&1 & WRK=$!
trap 'kill $SRV $WRK 2>/dev/null; set_embed "$EMBED_BASE_URL" "$EMBED_MODEL"; rm -f "$AJ" "$XJ"' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*5))s"
for i in $(seq 1 10); do grep -q "consuming" "$LOGW" 2>/dev/null && break; sleep 2; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C1 $RUN\"}"); SID=$(jget "$SP" id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

# 1 权限：非成员凭页面例外在 /search 中可见；归档后不可见
SP2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"C1X $RUN\"}"); SID2=$(jget "$SP2" id)
INV=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/invites -d "{\"email\":\"c1x$RUN@kh.local\",\"role\":\"viewer\",\"spaceId\":\"$SID2\"}")
TOK=$(jget "$INV" token)
curl -s -c "$XJ" -o /dev/null -X POST $BASE/invites/$TOK/accept -H 'Content-Type: application/json' -d "{\"email\":\"c1x$RUN@kh.local\",\"password\":\"Viewer12345\"}"
XC=$(csrf "$XJ")
XID=$(psql "select id from users where email='c1x$RUN@kh.local'")
TERM="例外词$RUN"
RX=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"例外页 $RUN\",\"content\":{\"markdown\":\"# 例外可见\\n\\n${TERM} 只应通过页面例外被检索到。\"}}")
RID=$(jget "$RX" id); wait_index "$RID"
search "$XJ" "$TERM"
chk "search-before-exception-empty" "0" "$(echo "$BODY" | grep -o "\"pageId\"" | wc -l)"
SET=$(curl -s -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PUT $BASE/pages/$RID/acl -d "{\"userId\":\"$XID\",\"level\":\"viewer\"}")
chk "acl-set" "200" "$(code_of "$SET")"
search "$XJ" "$TERM"
chk "search-exception-hit" "yes" "$(echo "$BODY" | grep -q "$RID" && echo yes)"
ARC=$(curl -s -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID -d '{"status":"archived"}')
chk "space-archived" "200" "$(code_of "$ARC")"
search "$XJ" "$TERM"
chk "search-archived-empty" "0" "$(echo "$BODY" | grep -o "\"pageId\"" | wc -l)"
curl -s -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID -d '{"status":"active"}'

# 2 软删不泄漏：块仍在库，搜索 0 命中
TERM2="软删词$RUN"
DP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"软删页 $RUN\",\"content\":{\"markdown\":\"# 软删\\n\\n${TERM2} 不应被检索。\"}}")
DPID=$(jget "$DP" id); wait_index "$DPID"
search "$AJ" "$TERM2"; chk "search-before-delete-hit" "yes" "$(echo "$BODY" | grep -q "$DPID" && echo yes)"
curl -s -o /dev/null -X DELETE -b "$AJ" -H "x-csrf-token: $AC" $BASE/pages/$DPID
chk "trashed-chunks-still-exist" "yes" "$([ "$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$DPID' and p.deleted_at is not null")" -gt 0 ] && echo yes)"
search "$AJ" "$TERM2"; chk "search-softdeleted-empty" "yes" "$(echo "$BODY" | grep -q "$DPID" || echo yes)"

# 3 分页：limit 打出 hasMore/nextCursor；offset+limit 超 200 → 400（先于终止条件）
search "$AJ" "检索" " -d limit=1"
chk "page-limit1-items" "1" "$(echo "$BODY" | grep -o "\"pageId\"" | wc -l)"
chk "page-limit1-hasMore" "yes" "$(echo "$BODY" | grep -q '"hasMore":true' && echo yes)"
NC=$(echo "$BODY" | sed -n 's/.*"nextCursor":"\([0-9]*\)".*/\1/p')
chk "page-nextCursor" "1" "$NC"
search "$AJ" "检索" " -d offset=150 -d limit=100"; chk "page-over-window-400" "400" "$CODE"
search "$AJ" "检索" " -d offset=190 -d limit=10"; chk "page-offset-past-end-200" "200" "$CODE"
chk "page-offset-past-end-empty" "0" "$(echo "$BODY" | grep -o "\"pageId\"" | wc -l)"

# 4 降级：路由指向不可达端点 → 200 + embedding_unavailable
set_embed "http://127.0.0.1:59999/v1" "$EMBED_MODEL"
search "$AJ" "检索"
chk "degraded-status-200" "200" "$CODE"
chk "degraded-code" "yes" "$(echo "$BODY" | grep -q 'embedding_unavailable' && echo yes)"
set_embed "$EMBED_BASE_URL" "$EMBED_MODEL"

# 5 过滤与联想（C.2）：空间/类型下沉 SQL；非法值 400；联想限 8 且不泄漏软删/归档
FT="过滤词$RUN"
P1=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"C2甲 $RUN\",\"content\":{\"markdown\":\"# 甲\\n\\n${FT} 甲页正文。\"}}")
P1ID=$(jget "$P1" id); wait_index "$P1ID"
P2=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID2\",\"title\":\"C2乙 $RUN\",\"content\":{\"markdown\":\"# 乙\\n\\n${FT} 乙页正文。\"}}")
P2ID=$(jget "$P2" id); wait_index "$P2ID"
search "$AJ" "$FT" " -d spaceIds=$SID"
chk "filter-space-only-hit" "yes" "$(echo "$BODY" | grep -q "$P1ID" && ! echo "$BODY" | grep -q "$P2ID" && echo yes)"
search "$AJ" "$FT" " -d spaceIds=$SID2"
chk "filter-space-other-hit" "yes" "$(echo "$BODY" | grep -q "$P2ID" && ! echo "$BODY" | grep -q "$P1ID" && echo yes)"
search "$AJ" "$FT" " -d types=file"
chk "filter-type-excludes-notes" "yes" "$(echo "$BODY" | grep -q "\"type\":\"note\"" || echo yes)"
chk "filter-type-file-absent" "yes" "$(echo "$BODY" | grep -q "$P1ID" || echo yes)"
search "$AJ" "$FT" " -d types=note"
chk "filter-type-includes-notes" "yes" "$(echo "$BODY" | grep -q "$P1ID" && echo yes)"
search "$AJ" "$FT" " -d spaceIds=not-a-uuid"
chk "filter-bad-space-400" "400" "$CODE"
search "$AJ" "$FT" " -d types=bogus"
chk "filter-bad-type-400" "400" "$CODE"
sug(){ curl -s -m 10 -b "$AJ" -G "$BASE/search/suggest" --data-urlencode "q=$1"; }
SUG=$(sug "C2甲")
chk "suggest-prefix-hit" "yes" "$(echo "$SUG" | grep -q "$P1ID" && echo yes)"
chk "suggest-limit-8" "yes" "$([ "$(echo "$SUG" | grep -o '"pageId"' | wc -l)" -le 8 ] && echo yes)"
SUG=$(sug "软删页 $RUN")
chk "suggest-softdeleted-empty" "yes" "$(echo "$SUG" | grep -q "$DPID" || echo yes)"
curl -s -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID2 -d '{"status":"archived"}'
SUG=$(sug "C2乙")
chk "suggest-archived-empty" "yes" "$(echo "$SUG" | grep -q "$P2ID" || echo yes)"
curl -s -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X PATCH $BASE/spaces/$SID2 -d '{"status":"active"}'

echo "API-RESULT pass=$pass fail=$fail"

if [ "${PERF:-1}" = "1" ]; then
  bash ./smoke-c1perf.sh "$RUN" || true
fi
echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true