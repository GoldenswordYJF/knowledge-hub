#!/usr/bin/env bash
# 选型前置探测：候选 ASR 包在清华源上的可得性与最新版本（只查元数据，不安装、不下权重）。
# 循环必须写在脚本文件里：内联 bash -c 的 $var 会被 Windows 参数转义吃掉。
# 运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/check-pkgs.sh
set -uo pipefail
PIP="https://pypi.tuna.tsinghua.edu.cn/simple"
cd "$(dirname "$0")/../.." || exit 1
for p in faster-whisper ctranslate2 rapidasr rapidaudio funasr modelscope onnxruntime onnxruntime-gpu soundfile; do
  echo "== $p"
  python3 -m pip index versions --disable-pip-version-check -i "$PIP" "$p" 2>&1 | grep -E 'Available versions:|ERROR' | cut -c1-100
done
