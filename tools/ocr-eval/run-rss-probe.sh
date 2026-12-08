#!/usr/bin/env bash
# 逐模式独立进程测峰值 RSS（同进程连跑会让 ru_maxrss 只增不减，数值不可信）。
set -uo pipefail
cd "$(dirname "$0")/../.."
PY=.venv-ocr/bin/python
for f in A_photo.jpg B_small.png; do
  for m in full draft; do
    "$PY" tools/ocr-eval/rss-probe.py "tools/ocr-eval/samples/$f" "$m" 2000 2>/dev/null
  done
done
echo RSS_DONE
