#!/usr/bin/env bash
# 文档内问答（/ai/page-ask）原始 SSE，用于区分"全局召回没送到块"与"模型不会用块"。
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-page-ask-raw.sh <pageId> "问题"
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1
PID="${1:?需要 pageId}"
Q="${2:?需要问题}"
curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -d "{\"pageId\":\"$PID\",\"message\":$(printf '%s' "$Q" | _json)}" \
  --max-time 180 "$KH_BASE/ai/page-ask" | python3 "$HERE/probe-chat-parse.py"
