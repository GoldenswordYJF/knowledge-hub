#!/usr/bin/env bash
# M-3 GPU 对照（已判定不接，仅留作复现）：GPU 只比 CPU int8 快 1.13 倍，cuBLAS 轮子已从 .venv-asr 卸载。
# 同一份 18 条语料，CUDA 两档量化 vs 已测 CPU int8。
# 显存由宿主模型服务占着（跑前基线记在日志里），所以全程 1 s 采样显存，跑完报峰值余量。
# 完成后再查 8080/8081/4000 健康，确认没有把模型服务顶掉。
set -u
cd "$(dirname "$0")/../.."
P=.venv-asr/bin/python
R=tools/asr-eval/run-asr.py
S=tools/asr-eval/samples
L=tools/asr-eval/results
mkdir -p "$L"

# WSL 里没有系统级 CUDA 运行库，CT2 找不到 libcublas.so.12 就直接抛错（不会退回 CPU）。
# pip 装的 nvidia-cublas-cu12 轮子把库放在 venv 内；该轮子已按 M-3 判定卸载，重跑前须先装回：
#   .venv-asr/bin/pip install -i https://pypi.tuna.tsinghua.edu.cn/simple nvidia-cublas-cu12==12.4.2.65
CUBLAS_DIR="$PWD/.venv-asr/lib/python3.10/site-packages/nvidia/cublas/lib"
if [ -d "$CUBLAS_DIR" ]; then
  export LD_LIBRARY_PATH="$CUBLAS_DIR:${LD_LIBRARY_PATH:-}"
else
  echo "提示：cuBLAS 轮子已卸载（GPU 判定不接），此脚本当前只留作复现，需先装回 nvidia-cublas-cu12"
fi

echo "基线 显存=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits) MiB"
: > "$L/m3-vram.txt"
( while [ -f "$L/m3-vram.txt" ]; do
    nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits >> "$L/m3-vram.txt" 2>/dev/null
    sleep 1
  done ) &
SAMP=$!

for cfg in "float16 m3-wsp-small-fp16" "int8_float16 m3-wsp-small-i8f16"; do
  set -- $cfg
  echo "=== whisper small cuda $1 ==="
  $P $R --engine whisper --size small --device cuda --compute-type "$1" --threads 4 --lang zh \
      --audio "$S" --tag "$2" || echo "RUN_FAIL $2"
done

kill $SAMP 2>/dev/null
rm -f "$L/m3-vram.txt.tmp"
echo "显存采样 $(wc -l < "$L/m3-vram.txt") 点，峰值 $(sort -n "$L/m3-vram.txt" | tail -1) MiB / 24463 MiB"
echo "跑后 显存=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits) MiB"
for u in http://127.0.0.1:4000/health http://172.29.64.1:8081/health http://172.29.64.1:8082/health; do
  echo "$u -> $(curl -s -m 5 -o /dev/null -w '%{http_code}' "$u")"
done
echo "M-3 done"
