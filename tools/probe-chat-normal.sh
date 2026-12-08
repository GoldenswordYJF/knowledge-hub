#!/usr/bin/env bash
# 正常（非降级）问答回归探针：8080 可用时，/ai/chat 必须由模型基于召回资料生成答案。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-chat-normal.sh
#   同上加 --dump 只打印每题指标、不断言（看原始回答用）
# 前置：8080 由 Starter 起好，model_providers.local-basalt.base_url 指向可达地址。
# 题目全部按语料里真实存在的事实编写（客户访谈纪要无报价，早期断言是错的）。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1

DUMP=0
[ "${1:-}" = "--dump" ] && DUMP=1
PARSE="$HERE/probe-chat-parse.py"

chat_metrics() {
  local out
  out=$(_chat_once "$1")
  # 限流（AiRateLimit 10 次/60 秒/用户）表现为拿不到 meta 事件，即 model=- sid=；
  # 这类空响应会让"该拒答"的题假绿、"该答"的题假红，等一个窗口重试一次再交出去。
  if printf '%s' "$out" | grep -q 'model=- '; then
    printf 'NOTE  %s → 命中限流，等 45 秒重试\n' "$1" >&2
    sleep 45
    out=$(_chat_once "$1")
  fi
  printf '%s\n' "$out"
}

_chat_once() {
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"message\":$(printf '%s' "$1" | _json)}" --max-time 180 "$KH_BASE/ai/chat" |
    python3 "$PARSE"
}

pass=0
fail=0

# 前置门禁：题目依赖的页面进了回收站时，拒答是正确行为，红的是探针前提 ⇒ 记 SKIP 不记 FAIL。
# （「客户访谈纪要」2026-11-25 被清掉，收口跑就是这样挂的两道题，留痕 R-1048。）
# 查库走 docker exec kh-pg，只在 WSL 内可用；查不动时 page_live 一律判"不在册" ⇒ 只会多 SKIP，不会假绿。
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
page_live(){ local id; id=$(psql "SELECT id FROM pages WHERE title LIKE '%$1%' AND deleted_at IS NULL LIMIT 1"); [ -n "$id" ]; }

skip=0

# expect_answer <问题> <答案须含（正则）> <期望首卡标题片段，"-" 表示不断言> [依赖页面] [正文字数下限，默认 20]
expect_answer() {
  if [ $# -ge 4 ] && ! page_live "$4"; then
    printf 'SKIP  %s（语料页「%s」不在册，题目前提已失效）\n' "$1" "$4"; skip=$((skip + 1)); return 0
  fi
  local out min="${5:-20}" n
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  n=$(printf '%s' "$out" | sed -n 's/^chars=\([0-9]*\).*/\1/p')
  local first_ok=1
  [ "$3" != "-" ] && { printf '%s' "$out" | grep -q "first=.*$3" || first_ok=0; }
  if [ "${n:-0}" -ge "$min" ] &&
     printf '%s' "$out" | grep -q 'degraded=-' &&
     printf '%s' "$out" | sed 's/.*answer=//' | grep -qE "$2" &&
     [ "$first_ok" = 1 ]; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望正文≥%s 字、无降级、答案含「%s」、首卡%s）\n        %s\n' "$1" "$min" "$2" \
      "$([ "$3" = "-" ] && echo '不断言' || echo "含「$3」")" "$out"; fail=$((fail + 1))
  fi
}

# expect_miss <问题>：语料外问题不得给卡片，也不得走降级通道
expect_miss() {
  local out
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  if printf '%s' "$out" | grep -q 'cards=0 ' && printf '%s' "$out" | grep -q 'degraded=-'; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望 cards=0、无降级）\n        %s\n' "$1" "$out"; fail=$((fail + 1))
  fi
}

# 正文类问题：答案必须复述资料里的具体事实
expect_answer "客户访谈纪要里，客户对数据出内网提了什么要求" "内网" "客户访谈纪要" 客户访谈纪要
expect_answer "访谈客户最看重搜索体验的哪几个入口" "搜索" "客户访谈纪要" 客户访谈纪要
expect_answer "DP83867 改造方案需不需要修改物理电路板" "不需要" "DP83867"
# RGMII 的信号数在 docx 与 T1_rgmii 转写里都有，首卡随打分在两页之间漂 ⇒ 不钉首卡；
# 模型按中文数词作答，判据同时接受「十四」与「14」；正确短答实测 16 字，20 字阈值会把它判红（开发记录 R-385 同款），这条放到 12 字。
expect_answer "RGMII 走线每个网口有多少个信号" "十四|14" "-" DP83867 12
expect_answer "水库大坝那份材料里十四五期间的任务要求是什么" "除险加固" "水库大坝" 水库大坝
expect_answer "机器视觉指南里提到了哪些产品" "机器视觉" "机器视觉指南" 机器视觉指南

# 语料外问题：不得凭空摆卡片，也不得走降级通道
expect_miss "辛迪加量子陀螺仪校准规程"
expect_miss "紫色河马的迁徙路线"
expect_miss "2027年火星殖民预算"

if [ "$DUMP" = 1 ]; then exit 0; fi
printf '\nPASS=%d FAIL=%d SKIP=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -eq 0 ]
