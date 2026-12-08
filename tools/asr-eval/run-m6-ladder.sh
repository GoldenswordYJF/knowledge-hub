#!/usr/bin/env bash
# M-6 资源护栏档位：每档一个进程（RLIMIT_AS 只能设小不能设大，必须分开跑）。
# 2 GiB 是解析器现在的硬止；16 GiB 是开 OCR 后放开的档位；0 表示不设限（对照）。
set -u
cd "$(dirname "$0")/../.."
P=.venv-asr/bin/python
M=tools/asr-eval/run-m6.py
A=tools/asr-eval/samples/S_hf_0.wav

for cap in 2 4 6 8 12 16 0; do
  echo -n "paraformer cap=${cap}  "
  $P $M --engine paraformer --cap-gib "$cap" --audio "$A" || true
done
for cap in 2 4 6 8 12 16 0; do
  echo -n "whisper small cap=${cap}  "
  $P $M --engine whisper --size small --cap-gib "$cap" --audio "$A" || true
done
for cap in 0 4 8; do
  echo -n "whisper tiny cap=${cap}  "
  $P $M --engine whisper --size tiny --cap-gib "$cap" --audio "$A" || true
done
echo "M-6 done"
