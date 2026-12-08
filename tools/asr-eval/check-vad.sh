#!/usr/bin/env bash
# silero VAD 权重取用探测：snakers4/silero-vad 需授权（401），GitHub release 资产名已变（404），
# 因此在公开镜像仓库里找一个带 silero_vad.onnx（或 model.onnx）的仓库，取到即停。
# 只影响 M-5（长音频分段），不阻塞环境就绪；跑通后把选中的仓库写进 download-models.sh。
# 运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/check-vad.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
PY=../../.venv-asr/bin/python
PROXY="${ASR_PROXY:-http://172.29.64.1:7897}"

$PY - "$PROXY" <<'PY'
import os, sys
from huggingface_hub import HfApi

proxy = sys.argv[1]
os.environ["HTTPS_PROXY"] = os.environ["HTTP_PROXY"] = proxy
os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"
api = HfApi(endpoint="https://hf-mirror.com")
cands = ["R4kSo1997/sherpa-onnx-silero-vad-v5", "mgonzs13/silero-vad-onnx", "onnx-community/silero-vad", "deepghs/silero-vad-onnx"]
for repo in cands:
    try:
        files = [s.rfilename for s in api.model_info(repo).siblings]
    except Exception as ex:
        print(f"SKIP  {repo}: {type(ex).__name__}")
        continue
    hit = [f for f in files if f.endswith(".onnx") and "vad" in f.lower() or f.endswith("silero_vad.onnx") or f == "model.onnx"]
    print(f"{repo}\n    onnx: {hit[:6]}")
PY
echo VAD_PROBE_DONE
