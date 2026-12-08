#!/usr/bin/env bash
# 移动端阅读页空间利用率探针：只读，不改数据。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-reader-mobile.sh [pageId]
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
WEB="${WEB:-http://127.0.0.1:5173}"
PAGE_ID="${1:-01a207dd-6f7d-7cae-acc5-b453929b2022}"
NODE="/mnt/c/Program Files/nodejs/node.exe"
"$NODE" tools/probe-reader-mobile.mjs "$WEB" "$PAGE_ID"
rc=$?
echo "RESULT reader-mobile rc=$rc"
exit $rc
