#!/usr/bin/env bash
# M-5 补充：VAD 分档灵敏度（最长语音段 × 触发阈值），看结论对参数敏不敏感。
set -u
cd "$(dirname "$0")/../.."
P=.venv-asr/bin/python
S=tools/asr-eval/samples/L1_long3m.wav

sens() {
  echo "=== maxdur=$1 thr=$2 tag=$3 ==="
  $P tools/asr-eval/run-m5.py --audio "$S" --max-duration "$1" --threshold "$2" --tag "$3" | tail -2
  $P tools/asr-eval/score.py "tools/asr-eval/results/asr-$3.json" | grep -E "L1_|→ "
}

sens 15 0.5 para-vad15
sens 25 0.3 para-vad25t30
sens 30 0.6 para-vad30t60
echo "M-5-sens done"
