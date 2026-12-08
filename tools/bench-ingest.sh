#!/usr/bin/env bash
# §8 批量入库成功率：N 份 Markdown 文件走上传→解析→分块→嵌入，统计 ready/失败与耗时。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT/apps/api"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4015}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-fs}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
N="${N:-50}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_bi_$RUN.txt
DIR=/tmp/kh_bi_$RUN
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

if pgrep -f "^node dist/(worker-main|main).js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑"; exit 2
fi
node dist/main.js >/tmp/kh_bi_api_$RUN.log 2>&1 & SRV=$!
node dist/worker-main.js >/tmp/kh_bi_worker_$RUN.log 2>&1 & WRK=$!
SID=""
cleanup(){
  kill $SRV $WRK 2>/dev/null
  [ -n "$SID" ] && psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
  [ -n "$SID" ] && psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  rm -rf "$DIR" "$AJ"
}
trap cleanup EXIT
for i in $(seq 1 20); do sleep 3; [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $BASE/health)" = "200" ] && break; done

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d '{"email":"admin@kh.local","password":"change_me_admin"}'
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
[ -n "$AC" ] || { echo "FAIL login"; exit 1; }
SID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"BI $RUN\"}" | jget id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

mkdir -p "$DIR"
echo "uploading $N files..."
T0=$(date +%s%3N)
JOBS=""
ok=0
for i in $(seq 1 $N); do
  f="$DIR/bench-$i.md"
  printf '# 批量入库样本 %s\n\n这是第 %s 份批量入库验收文件，代号 BATCH%s，用于统计成功率。\n\n## 内容\n\n每份文件的正文互不相同，避免内容哈希去重影响样本独立性。\n' "$i" "$i" "$RUN-$i" > "$f"
  out=$(curl -s -m 120 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" -F "file=@$f" -F "spaceId=$SID" -F "description=批量验收 $i" -X POST $BASE/uploads)
  code=${out##*$'\n'}; body=${out%$'\n'*}
  if [ "$code" = "201" ]; then
    jid=$(echo "$body" | jget jobId)
    [ -n "$jid" ] && JOBS="$JOBS $jid" && ok=$((ok+1))
  else
    echo "  upload $i -> $code $(echo "$body" | head -c 120)"
  fi
done
T1=$(date +%s%3N)
chk "uploads-accepted" "$N" "$ok"

ready=0; failed=0
for i in $(seq 1 100); do
  ready=$(psql "SELECT count(*) FROM ingestion_jobs j JOIN pages p ON p.id=j.page_id WHERE p.space_id='$SID' AND j.status='ready'")
  failed=$(psql "SELECT count(*) FROM ingestion_jobs j JOIN pages p ON p.id=j.page_id WHERE p.space_id='$SID' AND j.status='failed'")
  [ -z "$ready" ] && ready=0
  [ -z "$failed" ] && failed=0
  [ "$((ready+failed))" -ge "$ok" ] && break
  sleep 3
done
T2=$(date +%s%3N)
rate=$(python3 - "$ready" "$ok" <<'EOF'
import sys
r,n=int(sys.argv[1]),int(sys.argv[2])
print(f"{(100*r/n if n else 0):.1f}")
EOF
)
chk "success-rate-gte-98" "yes" "$(python3 -c "print('yes' if $rate >= 98 else 'no')")"
echo "RESULT n=$ok ready=$ready failed=$failed rate=${rate}% upload_ms=$((T1-T0)) total_ms=$((T2-T0))"
echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/purge-probe-spaces.sh" >/dev/null 2>&1 || true
exit $fail