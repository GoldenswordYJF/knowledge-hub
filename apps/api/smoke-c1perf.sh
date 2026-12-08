#!/usr/bin/env bash
# kh_perf 50k 检索验收：HNSW 计划（K=200×6）、两段式补取、p95、recall。
# 首次运行建库+migrate+50k fixture（数分钟）；之后复用 perf_metrics（FORCE=1 重建）。
set -uo pipefail
cd "$(dirname "$0")"
PG="docker exec kh-pg psql -q -U kh -d kh_perf"
pgq(){ $PG -tAc "$1" 2>/dev/null | tr -d '\r'; }
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PERF-PASS $1 ($3)"; pass=$((pass+1)); else echo "PERF-FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }

if [ -z "$(docker exec kh-pg psql -q -U kh -d postgres -tAc "select 1 from pg_database where datname='kh_perf'" | tr -d '\r')" ]; then
  echo "[perf] createdb kh_perf"
  docker exec kh-pg createdb -U kh kh_perf
fi
HAS_TABLE=$(docker exec kh-pg psql -q -U kh -d kh_perf -tAc "select to_regclass('public.perf_metrics') is not null" | tr -d '\r')
if [ "$HAS_TABLE" != "t" ]; then
  echo "[perf] prisma migrate deploy → kh_perf"
  DATABASE_URL="postgresql://kh:change_me_pg@localhost:5432/kh_perf" \
    npx prisma migrate deploy > var/smoke_c1perf_migrate.log 2>&1 || { echo "migrate failed"; tail -20 var/smoke_c1perf_migrate.log; exit 1; }
fi
NEED=${FORCE:-}
if [ -z "$NEED" ]; then
  CUR=$(pgq "select coalesce((select v from perf_metrics where k='chunks_total'),0)")
  [ "$CUR" != "50000" ] && NEED=1
fi
if [ -n "$NEED" ]; then
  echo "[perf] building 50k fixture (this takes minutes)"
  START=$(date +%s)
  docker exec -i kh-pg psql -q -U kh -d kh_perf < var/smoke_c1perf.sql > var/smoke_c1perf.out 2> var/smoke_c1perf.err
  RC=$?
  echo "[perf] fixture rc=$RC elapsed=$(( $(date +%s) - START ))s"
  [ $RC -ne 0 ] && { tail -30 var/smoke_c1perf.err; exit 1; }
else
  echo "[perf] reuse existing fixture（FORCE=1 可重建）"
fi
tail -6 var/smoke_c1perf.out 2>/dev/null

M(){ pgq "select coalesce((select v::text from perf_metrics where k='$1'),'')"; }
TOTAL=$(M chunks_total); VIS=$(M visible_chunks); REF=$(M refetch_triggers)
P95=$(M p95_ms); AVG=$(M avg_ms); MAXM=$(M max_ms)
RM=$(M recall_mean); RMIN=$(M recall_min)

echo "[perf] explain: 6×K=200 + 1×K=1000（后者允许精确 Seq Scan）"
docker exec -i kh-pg psql -q -U kh -d kh_perf < var/_c1_explain.sql > var/_c1_explain.out 2>&1
EH=$(grep -c "Index Scan using chunks_hnsw_idx" var/_c1_explain.out)
REFPLAN=$(sed -n '/K1000-REFETCH/,$p' var/_c1_explain.out | grep -m1 -E "Index Scan|Seq Scan|Bitmap" | sed 's/^ *//')

echo "[perf] chunks=$TOTAL visible=$VIS refetch=$REF p95=${P95}ms avg=${AVG}ms max=${MAXM}ms recall=$RM/$RMIN hnsw_explain=$EH/6"
echo "[perf] K1000 refetch plan: $REFPLAN"
chk "perf-chunks-50k" "50000" "$TOTAL"
chk "perf-visible-less-than-total" "yes" "$([ "${VIS:-0}" -lt 50000 ] && [ "${VIS:-0}" -gt 30000 ] && echo yes)"
chk "perf-refetch-triggered" "yes" "$([ "${REF:-0}" -gt 0 ] && echo yes)"
chk "perf-hnsw-explain-6" "6" "$EH"
chk "perf-p95-under-500ms" "yes" "$(awk -v v="${P95:-9999}" 'BEGIN{print (v<500)?"yes":"no"}')"
chk "perf-recall-mean-ge-0.9" "yes" "$(awk -v v="${RM:-0}" 'BEGIN{print (v>=0.9)?"yes":"no"}')"

echo "PERF-RESULT pass=$pass fail=$fail"
[ $fail -eq 0 ]