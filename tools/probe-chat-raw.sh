#!/usr/bin/env bash
# 打印单个问题的 /ai/chat 原始 SSE（排查事件顺序/字段用，不断言）。
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-chat-raw.sh "问题"
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1
Q="${1:-客户访谈纪要里的报价是多少}"
curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -d "{\"message\":$(printf '%s' "$Q" | _json)}" --max-time 180 "$KH_BASE/ai/chat" |
  sed 's/data: \(.\{160\}\).*/data: \1…/'
