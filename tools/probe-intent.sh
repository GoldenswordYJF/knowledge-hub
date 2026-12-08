#!/usr/bin/env bash
# 意图→过滤探针：/search 的时间与类别条件、纯浏览腿，以及问答里的"找文件"语义。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-intent.sh
# 语料前提（回归夹具）：图片若干（png/jpg）、PDF 数份、1 张 CSV、1 个 txt。
# **条数只作下限，不作精确值**：夹具会随其它探针复跑增长，精确条数等于把语料态当被测行为（留痕 R-1041）。
set -u
cd "$(dirname "$0")" && source ./probe-lib.sh
probe_login || exit 1

pass=0
fail=0
skip=0
TODAY=$(date +%F)
YESTERDAY=$(date -d "yesterday" +%F)

# expect_search <描述> <期望条数> <期望标题片段> <curl 参数…>
expect_search() {
  local desc="$1" want_n="$2" want_title="$3"; shift 3
  local out
  out=$(probe_search_get "$@" 2>&1)
  if printf '%s' "$out" | grep -q "^N=$want_n$" &&
     { [ -z "$want_title" ] || printf '%s' "$out" | grep -q "$want_title"; }; then
    printf 'PASS  %s（N=%s）\n' "$desc" "$want_n"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望 N=%s、含 %s）\n%s\n' "$desc" "$want_n" "$want_title" "$out"; fail=$((fail + 1))
  fi
}

# expect_status <描述> <期望状态码> <curl 参数…>
expect_status() {
  local desc="$1" want="$2"; shift 2
  local code
  code=$(probe_status "$@")
  if [ "$code" = "$want" ]; then
    printf 'PASS  %s（HTTP %s）\n' "$desc" "$code"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望 HTTP %s，实际 %s）\n' "$desc" "$want" "$code"; fail=$((fail + 1))
  fi
}

# expect_chat <问题> <期望正文片段> <期望首卡片段>
# 这 4 条断言的是"降级清单"形态（模型不可用时按命中强度列文件），
# 8080 在线时改由模型作答，形态不同 → 打 SKIP 而不是 FAIL（正常回答的回归见 probe-chat-normal.sh）。
expect_chat() {
  local out
  out=$(probe_chat "$1" 2>&1)
  if ! printf '%s' "$out" | grep -q "模型服务当前不可用"; then
    printf 'SKIP  %s（8080 在线，本题断言降级清单形态）\n' "$1"; skip=$((skip + 1)); return 0
  fi
  if printf '%s' "$out" | grep -q "CARDS: \[.*$3" && { [ -z "$2" ] || printf '%s' "$out" | grep -q "$2"; }; then
    printf 'PASS  %s → %s\n' "$1" "$3"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望含 %s / 首卡 %s）\n%s\n' "$1" "$2" "$3" "$out"; fail=$((fail + 1))
  fi
}

# expect_each <描述> <每行必须匹配的正则> <curl 参数…>：断言「过滤真的生效」，不断言夹具条数
# （条数会随语料增长漂移——2026-11-28 收口时 PDF 已从 2 份涨到 4 份、11-28 当天没有图片上传，
#   精确条数把语料态当成了被测行为，3 条 FAIL 全是这个原因，过滤器本身逐条命中 badges=['filter']）。
expect_each() {
  local desc="$1" pat="$2"; shift 2
  local out n bad
  out=$(probe_search_get "$@" 2>&1)
  n=$(printf '%s' "$out" | sed -n 's/^N=\([0-9]*\)$/\1/p')
  bad=$(printf '%s' "$out" | grep -v '^N=' | grep -cv "$pat")
  if [ "${n:-0}" -ge 1 ] && [ "${bad:-1}" -eq 0 ]; then
    printf 'PASS  %s（N=%s，%s 条全中）\n' "$desc" "$n" "$n"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望每条含 %s，N=%s 不匹配=%s）\n%s\n' "$desc" "$pat" "${n:-?}" "${bad:-?}" "$out"; fail=$((fail + 1))
  fi
}

# expect_window <描述> <since> <until> <curl 参数…>：返回行的 createdAt 必须落在 [since, until) 内
expect_window() {
  local desc="$1" since="$2" until="$3"; shift 3
  local out bad
  out=$(probe_search_get "$@" 2>&1)
  bad=$(printf '%s' "$out" | python3 -c '
import re
import sys
since, until = sys.argv[1], sys.argv[2]
bad = 0
for line in sys.stdin:
    m = re.search(r"(\d{4}-\d{2}-\d{2})\s*$", line.rstrip())
    if m and (m.group(1) < since or m.group(1) >= until):
        bad += 1
print(bad)' "$since" "$until")
  if [ "${bad:-1}" -eq 0 ]; then
    printf 'PASS  %s（窗口 [%s,%s) 无越界，%s）\n' "$desc" "$since" "$until" "$(printf '%s' "$out" | head -1)"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（窗口 [%s,%s) 越界 %s 条）\n%s\n' "$desc" "$since" "$until" "$bad" "$out"; fail=$((fail + 1))
  fi
}

# 1) 纯条件浏览：无关键词，按上传时间倒序列出
expect_each "R-16 类别=图片" '\.\(png\|jpg\|jpeg\|webp\|gif\)' --data-urlencode kind=image --data-urlencode limit=10
expect_each "R-16 类别=PDF" '\.pdf' --data-urlencode kind=pdf --data-urlencode limit=10
expect_window "R-16 今天窗口" "$TODAY" "2099-01-01" --data-urlencode kind=image --data-urlencode "since=$TODAY"
expect_window "R-16 昨天窗口" "$YESTERDAY" "$TODAY" --data-urlencode kind=image --data-urlencode "since=$YESTERDAY" --data-urlencode "until=$TODAY"

# 2) 条件与关键词叠加：过滤只缩小候选集，排序仍按命中强度
expect_search "R-23 关键词+类别" 1 "中等负载.CSV" --data-urlencode "q=中等负载" --data-urlencode kind=sheet
expect_search "R-23 窗口内无命中" 0 "" --data-urlencode "q=中等负载" --data-urlencode "since=2030-01-01"

# 3) 入参校验
expect_status "R-24 空关键词且无条件 → 400" 400
expect_status "R-24 非法类别 → 400" 400 --data-urlencode kind=bogus
expect_status "R-24 非法时间 → 400" 400 --data-urlencode "q=中等负载" --data-urlencode "since=昨天"

# 4) 问答入口：找文件语义走过滤；内容问题不受影响；筛空则回退
expect_chat "帮我找一下今天上传的图片" "按上传时间与类别筛选" "20261121_123742.jpg"
expect_chat "最近上传的PDF有哪些" "" "ug585"
expect_chat "水库大坝的监测数据怎么看" "" "水库大坝安全监测"
expect_chat "2025年的水库大坝监测数据" "" "水库大坝安全监测"

printf '\nPASS=%d FAIL=%d SKIP=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -eq 0 ]
