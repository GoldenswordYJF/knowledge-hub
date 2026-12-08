#!/usr/bin/env bash
# /search 时延对照（纯关键词 / 关键词+类别 / 纯类别 / 浏览+时间）
set -u
cd "$(dirname "$0")" && source ./probe-lib.sh
probe_login >/dev/null || exit 1

timeit() {
  local desc="$1"; shift
  local a=()
  for i in 1 2 3; do
    a+=("$(curl -s -o /dev/null -w '%{time_total}' -b "$KH_JAR" -G "$@" "$KH_BASE/search")")
  done
  printf '%-26s %s s\n' "$desc" "$(printf '%s ' "${a[@]}")"
}

timeit "q=中等负载" --data-urlencode "q=中等负载"
timeit "q+kind=sheet" --data-urlencode "q=中等负载" --data-urlencode "kind=sheet"
timeit "kind=image 浏览" --data-urlencode "kind=image"
timeit "kind=image+since 今天" --data-urlencode "kind=image" --data-urlencode "since=$(date +%F)"
timeit "q=水库大坝 基线" --data-urlencode "q=水库大坝的监测数据怎么看"
