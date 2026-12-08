#!/usr/bin/env bash
# 选型前置探测 2：中文向的 onnx 栈（sherpa-onnx 系列）在清华源上的可得性，只查元数据。
# 运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/check-pkgs2.sh
set -uo pipefail
PIP="https://pypi.tuna.tsinghua.edu.cn/simple"
cd "$(dirname "$0")/../.." || exit 1
for p in sherpa-onnx sherpa-onnx-core sherpa-onnx-cpu sherpa-onnx-nvidia sherpa-onnx-directml; do
  echo "== $p"
  python3 -m pip index versions --disable-pip-version-check -i "$PIP" "$p" 2>&1 | grep -E 'Available versions:|ERROR' | cut -c1-100
done
