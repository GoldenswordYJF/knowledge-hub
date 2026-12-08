#!/usr/bin/env bash
# 本片（问答修复 + 补抽收尾两处管线修复）的回归总跑：逐条列出探针结果，任一非零即失败。
set -uo pipefail
cd "$(dirname "$0")/.."
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
rc=0
run() {
  local name="$1"; shift
  local out
  out=$("$@" 2>&1 | tail -3)
  echo "== $name"
  echo "$out"
  echo "$out" | grep -qE 'FAIL=0|PASS=[0-9]+ FAIL=0' || { echo "!! $name 未见全绿结论"; rc=1; }
}
run_in_api() {
  local name="$1"; shift
  local out
  out=$(cd apps/api && pnpm exec tsx "$@" 2>&1 | tail -3)
  echo "== $name"
  echo "$out"
  echo "$out" | grep -qiE 'fail[= ]*0' || { echo "!! $name 未见全绿结论"; rc=1; }
}
run "probe-kg-k3"        node tools/probe-kg-k3.mjs
run "probe-kg-acl"       npx tsx tools/probe-kg-acl.mts
run "probe-kg-k1"        bash tools/probe-kg-k1.sh
run "probe-kg-gold"      bash tools/probe-kg-gold.sh
run "probe-kg-k0"        npx tsx tools/probe-kg-k0.mjs
run_in_api "probe-chat-stream" ../../tools/probe-chat-stream.mts
run_in_api "probe-topic-jobid" ../../tools/probe-topic-jobid.mts
echo "REGRESSION rc=$rc"
exit $rc
