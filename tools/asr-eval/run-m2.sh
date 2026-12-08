#!/usr/bin/env bash
# M-2 CPU 吞吐阶梯：模型尺寸 × 线程数。每条一个独立进程，跑完整 18 条语料（504 s）。
set -u
cd "$(dirname "$0")/../.."
P=.venv-asr/bin/python
R=tools/asr-eval/run-asr.py
S=tools/asr-eval/samples

run() {
  local tag=$1
  shift
  echo "=== $tag: $* ==="
  $P $R --audio "$S" --tag "$tag" "$@" || echo "RUN_FAIL $tag"
}

# 尺寸阶梯（whisper，8 线程，int8）
run wsp-tiny-cpu8 --engine whisper --size tiny --device cpu --compute-type int8 --threads 8 --lang zh
run wsp-base-cpu8 --engine whisper --size base --device cpu --compute-type int8 --threads 8 --lang zh

# 线程阶梯（paraformer int8）
run para-cpu1 --engine paraformer --device cpu --compute-type int8 --threads 1 --lang zh
run para-cpu2 --engine paraformer --device cpu --compute-type int8 --threads 2 --lang zh
run para-cpu4 --engine paraformer --device cpu --compute-type int8 --threads 4 --lang zh

# 线程阶梯（whisper small）
run wsp-small-cpu4 --engine whisper --size small --device cpu --compute-type int8 --threads 4 --lang zh
run wsp-small-cpu2 --engine whisper --size small --device cpu --compute-type int8 --threads 2 --lang zh
echo "M-2 done"
