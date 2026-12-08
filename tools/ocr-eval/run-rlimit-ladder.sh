#!/usr/bin/env bash
# RLIMIT_AS 档位补充：12/16 GiB 与不设限（0）三种，判断 OCR 能不能沿用解析器的内存硬止。
# 用法：bash tools/ocr-eval/run-rlimit-ladder.sh [图片]
set -u
cd "$(dirname "$0")"
IMG="${1:-samples/A_photo.jpg}"
for g in 12 16 0; do
  timeout 240 ../../.venv-ocr/bin/python rlimit-probe.py "$g" "$IMG" 2>&1 | tail -1
done
