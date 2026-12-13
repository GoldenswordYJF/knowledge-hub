#!/usr/bin/env bash
# 词块挤占上下文回归探针：
#   网页剪存的表格每格一块、标题残片单独成块，这类 2–7 字"词块"稠密相似度可达 0.999、
#   重排分 0.93（重排文档串是「标题\n正文」，标题本身就把分抬上去），于是每页的补块名额
#   被它们占满，同页真正的正文定义块进不了上下文，模型只能按提示词回"知识库中未找到相关内容"。
#   手机简洁模式没有「找文件」入口，拒答后只剩关键词文件清单，看起来就像"搜了没结果"。
# 判据：这类问句必须由模型给出正文答案并带引用卡（noAnswer=0），语料外问句仍须拒答（不误放行）。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/probe-rag-thin-chunk.sh
#   同上加 --dump 只打印每题指标、不断言
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1

DUMP=0
[ "${1:-}" = "--dump" ] && DUMP=1
PARSE="$HERE/probe-chat-parse.py"

_chat_once() {
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"message\":$(printf '%s' "$1" | _json)}" --max-time 180 "$KH_BASE/ai/chat" |
    python3 "$PARSE"
}

chat_metrics() {
  local out attempt
  # 与 probe-chat-normal.sh 同款：限流时空响应会让"该答"的题假红。
  # 整轮 6 题连打更容易撞限流窗口，按 60/120 秒退避、最多发三次。
  for attempt in 1 2 3; do
    out=$(_chat_once "$1")
    printf '%s' "$out" | grep -q 'model=- ' || break
    [ "$attempt" = 3 ] && break
    printf 'NOTE  %s → 命中限流，等 %s 秒重试\n' "$1" "$((attempt * 60))" >&2
    sleep $((attempt * 60))
  done
  printf '%s\n' "$out"
}

pass=0
fail=0

# expect_answer <问题> <答案须含（正则）> <期望首卡标题片段，"-" 表示不断言> [正文字数下限，默认 12]
expect_answer() {
  local out n first_ok=1
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  n=$(printf '%s' "$out" | sed -n 's/^chars=\([0-9]*\).*/\1/p')
  [ "$3" != "-" ] && { printf '%s' "$out" | grep -q "first=.*$3" || first_ok=0; }
  if [ "${n:-0}" -ge "${4:-12}" ] &&
     printf '%s' "$out" | grep -q 'degraded=-' &&
     printf '%s' "$out" | grep -q 'noAnswer=0' &&
     printf '%s' "$out" | sed 's/.*answer=//' | grep -qE "$2" &&
     [ "$first_ok" = 1 ]; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望正文≥%s 字、无降级、非拒答、答案含「%s」、首卡含「%s」）\n        %s\n' \
      "$1" "${4:-12}" "$2" "$3" "$out"; fail=$((fail + 1))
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

# 词块密集型文档：问句就是文档标题里的词，答案只存在于正文块
expect_answer "李群" "流形|群公理|光滑" 李群入门小手册
expect_answer "李群是什么" "流形|群公理|光滑" 李群入门小手册
expect_answer "什么是李代数" "切空间|单位元|括号" "-"
expect_answer "李群和李代数的关系" "李代数|切空间|伴随" "-"
# 语料外问题：名额放宽后仍不得凭空摆卡片
expect_miss "紫色河马的迁徙路线"
expect_miss "辛迪加量子陀螺仪校准规程"

if [ "$DUMP" = 1 ]; then exit 0; fi
printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
