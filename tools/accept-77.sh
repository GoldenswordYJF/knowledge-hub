#!/usr/bin/env bash
# 06 §7.7 M1 验收 12 行 + 第 18 行串联：复用既有冒烟/探针，最后输出逐行结论。
# 前置：web(:5173) 与 8080/8081 在线；脚本先用线上 API 跑 375×667 版式探针，
# 随后停掉线上 API/Worker（各冒烟会自起实例），结束时不再拉起。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
OUT="$ROOT/var/accept-77/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
WIP=$(hostname -I | awk '{print $1}')
BASE="http://127.0.0.1:5173"
API="http://$WIP:4000"
declare -A ROW;
fail_rows=0

say(){ echo "[accept-77] $*"; }
mark(){ ROW[$1]="$2"; echo "ROW $1 $2"; }

run_suite(){ # $1 tag, $2 dir, $3 cmd
  local tag=$1 dir=$2 cmd=$3 log="$OUT/$1.log" out rc
  say "run $tag"
  ( cd "$dir" && eval "$cmd" ) >"$log" 2>&1; rc=$?
  out=$(grep -E "RESULT pass=[0-9]+ fail=[0-9]+|PASS=[0-9]+ FAIL=[0-9]+" "$log" | tail -1)
  if echo "$out" | grep -qE "fail=0|FAIL=0" && [ "$rc" = "0" ]; then
    say "$tag PASS ($out)"
    return 0
  fi
  say "$tag FAIL rc=$rc ($out) -> $log"
  tail -8 "$log" | sed 's/^/  /'
  return 1
}

check_rows(){ # $1 row list "1,2,3" ; $2 result pass|fail
  IFS=',' read -ra rs <<< "$1"
  for r in "${rs[@]}"; do
    if [ "$2" = "pass" ]; then ROW["$r"]="${ROW[$r]:+${ROW[$r]},}ok"; else ROW["$r"]="${ROW[$r]:+${ROW[$r]},}fail"; fi
  done
}

# —— 第 12 行：移动端 375×667 版式（需线上 API，先跑）——
say "mobile probe $BASE api=$API"
if "/mnt/c/Program Files/nodejs/node.exe" tools/probe-mobile.mjs "$BASE" "$API" >"$OUT/mobile.json" 2>"$OUT/mobile.err"; then
  mobile_pass=yes
else
  mobile_pass=no
fi
grep -q '"pass": true' "$OUT/mobile.json" && mobile_pass=yes || mobile_pass=no
[ "$mobile_pass" = yes ] && check_rows "12" pass || check_rows "12" fail

# —— 停线上实例，交给各冒烟自起 ——
for pat in '^node dist/main.js' '^node dist/worker-main.js'; do
  pids=$(pgrep -f "$pat" || true)
  [ -n "$pids" ] && kill $pids && say "stopped $pat: $pids"
done
sleep 2
if pgrep -f '^node dist/' >/dev/null; then say "仍有 dist 实例，终止"; exit 2; fi

ok(){ check_rows "$1" pass; }
bad(){ check_rows "$1" fail; }

run_suite smoke-a apps/api "bash smoke-a.sh" && ok 1,10 || bad 1,10
run_suite smoke-u apps/api "bash smoke-u.sh" && ok 2,8 || bad 2,8
run_suite smoke-x apps/api "bash smoke-x.sh" && ok 2 || bad 2
run_suite smoke-c3 apps/api "bash smoke-c3.sh" && ok 3,4,6 || bad 3,4,6
run_suite smoke-c4 apps/api "bash smoke-c4.sh" && ok 4 || bad 4
run_suite smoke-c5 apps/api "bash smoke-c5.sh" && ok 5 || bad 5
run_suite probe-approvals tools "bash probe-approvals.sh" && ok 6 || bad 6
run_suite smoke-r apps/api "bash smoke-r.sh" && ok 7,9 || bad 7,9
run_suite smoke-c1 apps/api "PERF=0 bash smoke-c1.sh" && ok 7 || bad 7
run_suite probe-trash tools "bash probe-trash.sh" && ok 8 || bad 8
run_suite smoke-e1 apps/api "bash smoke-e1.sh" && ok 18 || bad 18
run_suite smoke-e2 apps/api "bash smoke-e2.sh" && ok 10 || bad 10
run_suite smoke-e3 apps/api "bash smoke-e3.sh" && ok 11 || bad 11

# 第 6 行的「备用不绕过审批」由 probe-approvals 的收回即时 503 断言覆盖；
# 第 11 行 RTO 以 restore-drill 历史实测为准，本次只验备份产物与校验和。
say "results:"
for r in 1 2 3 4 5 6 7 8 9 10 11 12 18; do
  v=${ROW[$r]:-missing}
  if echo "$v" | grep -q fail; then fail_rows=$((fail_rows+1)); fi
  printf "  row %-2s %s\n" "$r" "$v"
done
echo "ACCEPT-77 rows_fail=$fail_rows artifacts=$OUT"
[ "$fail_rows" = 0 ]