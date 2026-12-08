#!/usr/bin/env bash
# 知识图谱 UI 探针：无头 Edge 经 5173 代理，只读、无夹具、不改数据；截图落 var/graph-ui。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-graph-ui.sh
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
WEB="${WEB:-http://127.0.0.1:5173}"
NODE="/mnt/c/Program Files/nodejs/node.exe"
"$NODE" tools/probe-graph-ui.mjs "$WEB"