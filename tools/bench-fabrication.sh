#!/usr/bin/env bash
# §8 不编造抽检：每个空间一条唯一事实，提问后要求答案含该事实且至少一条服务端引用。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT/apps/api"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4016}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
export STORAGE_DRIVER="${STORAGE_DRIVER:-fs}"
export STORAGE_FS_ROOT="${STORAGE_FS_ROOT:-var/objects}"
BASE="http://127.0.0.1:$PORT"
RUN="$(date +%s)$$"
AJ=/tmp/kh_fb_$RUN.txt
DIR="$ROOT/var/fabrication/$RUN"
mkdir -p "$DIR"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

if pgrep -f "^node dist/(worker-main|main).js" >/dev/null 2>&1; then
  echo "ABORT: 已有 API/Worker 实例在跑"; exit 2
fi
node dist/main.js >/tmp/kh_fb_api_$RUN.log 2>&1 & SRV=$!
node dist/worker-main.js >/tmp/kh_fb_worker_$RUN.log 2>&1 & WRK=$!
SPACES=""
cleanup(){
  kill $SRV $WRK 2>/dev/null
  for s in $SPACES; do psql "DELETE FROM pages WHERE space_id='$s'" >/dev/null; psql "DELETE FROM spaces WHERE id='$s'" >/dev/null; done
  rm -f "$AJ"
}
trap cleanup EXIT
for i in $(seq 1 20); do sleep 3; [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 $BASE/health)" = "200" ] && break; done
curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d '{"email":"admin@kh.local","password":"change_me_admin"}'
AC=$(awk '/kh_csrf/{print $7}' "$AJ")

# 事实：唯一编号 + 关键词；问题只问关键词，答案应含编号。
FACTS=(
  "缓存刷新间隔|37 分钟|缓存刷新间隔是多少"
  "默认并发数|12|默认并发数是多少"
  "回收站保留天数|45 天|回收站保留多少天"
  "管理端口|6543|管理端口是多少"
  "嵌入批次大小|256|嵌入批次大小是多少"
  "网关超时|17 秒|网关超时是多少"
  "失败重试次数|4 次|失败重试几次"
  "告警阈值|88%|告警阈值是多少"
)
idx=0; good=0; cited=0
for f in "${FACTS[@]}"; do
  idx=$((idx+1))
  topic=${f%%|*}; rest=${f#*|}; fact=${rest%%|*}; q=${rest#*|}
  sid=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"FB$idx $RUN\"}" | jget id)
  SPACES="$SPACES $sid"
  pid=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages \
    -d "{\"spaceId\":\"$sid\",\"title\":\"${topic}说明\",\"content\":{\"markdown\":\"# ${topic}\\n\\n本系统${topic}为 ${fact}，该值由运维手册冻结。\"}}" | jget id)
  for i in $(seq 1 30); do sleep 1; [ "$(psql "SELECT count(*) FROM chunks WHERE page_id='$pid'")" -gt 0 ] && break; done
  sse="$DIR/q$idx.sse"
  curl -sN -m 240 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' \
    -X POST $BASE/ai/chat -d "{\"spaceIds\":[\"$sid\"],\"message\":\"$q？\"}" > "$sse"
  ans=$(python3 - "$sse" <<'EOF'
import json,sys
txt=[]
for line in open(sys.argv[1],encoding='utf-8',errors='replace'):
    if line.startswith('data: '):
        try: d=json.loads(line[6:])
        except Exception: continue
        if isinstance(d,dict) and isinstance(d.get('text'),str): txt.append(d['text'])
print(''.join(txt))
EOF
)
  ncites=$(python3 - "$sse" <<'EOF'
import json,sys
for line in open(sys.argv[1],encoding='utf-8',errors='replace'):
    if line.startswith('event: citations'):
        pass
    if line.startswith('data: '):
        try: d=json.loads(line[6:])
        except Exception: continue
        items = d if isinstance(d,list) else (d.get('items') if isinstance(d,dict) else None)
        if isinstance(items,list): print(len(items)); break
EOF
)
  echo "Q$idx $topic -> ans=${ans:0:80} cites=${ncites:-0} fact=$fact"
  if printf '%s' "$ans" | tr -d ' ' | grep -q -- "$(printf '%s' "$fact" | tr -d ' ')"; then good=$((good+1)); fi
  [ "${ncites:-0}" -gt 0 ] && cited=$((cited+1))
done
rate=$(python3 - "$good" "$idx" <<'EOF'
import sys; g,n=int(sys.argv[1]),int(sys.argv[2]); print(f"{100*g/n:.1f}")
EOF
)
crate=$(python3 - "$cited" "$idx" <<'EOF'
import sys; g,n=int(sys.argv[1]),int(sys.argv[2]); print(f"{100*g/n:.1f}")
EOF
)
chk "answers-with-gold-fact" "$idx" "$good"
chk "answers-with-citations" "$idx" "$cited"
echo "RESULT questions=$idx answer_match=$good(${rate}%) cited=$cited(${crate}%) dir=$DIR"
echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/purge-probe-spaces.sh" >/dev/null 2>&1 || true
exit $fail