#!/usr/bin/env bash
# 权重下载通道测速：同一段 4 MB 分别从 hf-mirror / 宿主代理直连 HF / modelscope 取，选快的。
# 只下 4 MB，不落盘不留副本。运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/check-speed.sh
set -uo pipefail
U=8388608   # 4 MB
t() {  # t <名称> <url> <代理>
  local name="$1" url="$2" proxy="${3:-}"
  local s0 t0 mb
  s0=$(date +%s.%N)
  mb=$(curl -sL --max-time 40 ${proxy:+-x "$proxy"} -r 0-$((U - 1)) -o /dev/null -w '%{size_download}' "$url" 2>/dev/null || echo 0)
  t0=$(awk -v a="$s0" -v b="$(date +%s.%N)" 'BEGIN{print b-a}')
  awk -v n="$name" -v sz="$mb" -v d="$t0" 'BEGIN{printf "%-22s %6.2f MB/s  (%d B / %.1fs)\n", n, (sz/1048576)/(d>0?d:1), sz, d}'
}
cd "$(dirname "$0")/../.." || exit 1
t "hf-mirror" "https://hf-mirror.com/Systran/faster-whisper-small/resolve/main/model.bin"
t "hf.co via 127.0.0.1:7897" "https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin" "http://127.0.0.1:7897"
t "hf.co via host 172.29.64.1:7897" "https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin" "http://172.29.64.1:7897"
t "modelscope paraformer" "https://www.modelscope.cn/models/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/master/model.int8.onnx"
echo SPEED_DONE
