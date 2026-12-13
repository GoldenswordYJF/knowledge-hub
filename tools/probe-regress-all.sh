#!/usr/bin/env bash
# 检索/问答链路一键回归（WSL 内运行；API 与侧车需在跑）。
#   bash tools/probe-regress-all.sh
# 覆盖：判据单测 → 重排门禁 → 薄块补召回 → 裸关键词综述（现网） → 简洁模式拒答兜底（现网浏览器）。
# 每套都是独立退出码，任一红即整体红；末尾打印汇总。
set -uo pipefail
cd /mnt/d/Models/knowledge-hub || exit 1
declare -a names=() oks=()
fail=0

run() {
  local name="$1"; shift
  echo "########## ${name} ##########"
  if "$@"; then
    names+=("$name"); oks+=("PASS")
  else
    names+=("$name"); oks+=("FAIL"); fail=1
  fi
}

# 需要宿主机 5173（Windows 侧 node tools/serve-web.mjs）的用例：在 WSL 里跑必然连不上，
# 连不上就记 SKIP，不算红——避免把"环境不在这台"误读成"用例挂了"。
run_host_ui() {
  local name="$1"; shift
  if ! curl -s -o /dev/null --max-time 3 http://127.0.0.1:5173/simple; then
    echo "########## ${name} ##########"
    echo "SKIP  ${name}：127.0.0.1:5173 不可达（这条要在 Windows 宿主上跑：node tools/${name}.mjs）"
    names+=("$name"); oks+=("SKIP")
    return 0
  fi
  run "$name" "$@"
}

run_api() {
  (cd apps/api && DATABASE_URL=postgresql://kh:kh_dev_pw_2026@localhost:5432/kh \
    KH_HOST_IP=172.29.64.1 ./node_modules/.bin/tsx ../../tools/"$1" "${@:2}")
}

run "bare-topic-unit" node tools/probe-bare-topic-unit.mjs
run "rerank-gate" run_api probe-rerank-gate.ts
run "rag-thin-chunk" bash tools/probe-rag-thin-chunk.sh
run "bare-topic-live" bash tools/probe-bare-topic-live.sh
run_host_ui "simple-related" node tools/probe-simple-related.mjs

echo
echo "########## 汇总 ##########"
for i in "${!names[@]}"; do
  printf '%-18s %s\n' "${names[$i]}" "${oks[$i]}"
done
exit "$fail"
