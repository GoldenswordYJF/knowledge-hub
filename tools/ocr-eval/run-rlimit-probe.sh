#!/usr/bin/env bash
# 逐档试 RLIMIT_AS（2/4/6/8 GiB），每档一个进程：找出 RapidOCR 能活下来的最小上限。
# 用法：bash tools/ocr-eval/run-rlimit-probe.sh [图片]
set -u
cd "$(dirname "$0")"
IMG="${1:-samples/D_scan_p1.png}"
for g in 2 4 6 8; do
  timeout 300 ../../.venv-ocr/bin/python rlimit-probe.py "$g" "$IMG" 2>&1 | tail -1
done
