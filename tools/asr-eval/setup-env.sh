#!/usr/bin/env bash
# ASR 实验环境搭建（M-1…M-7 已跑完，口径与结果见本目录 README.md；本脚本只负责复现环境）。
# 与线上解析 venv（.venv-parser）和 OCR 实验 venv（.venv-ocr）完全隔离：
# 只装到仓库内 .venv-asr（gitignore `.venv*/`），权重进 tools/asr-eval/models/（gitignore `models/`），
# 线上 apps/ 与 tools/parser/ 一字未改。可重复执行（幂等）。
# 运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/setup-env.sh
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
PIP="https://pypi.tuna.tsinghua.edu.cn/simple"
mkdir -p tools/asr-eval/models tools/asr-eval/samples tools/asr-eval/results

echo "== venv =="
[ -x .venv-asr/bin/python ] || python3 -m venv .venv-asr
.venv-asr/bin/python -V

echo "== pip：两条候选路（都不拉 torch，避免 2 GB 依赖和显存争用） =="
# 1) faster-whisper = CTranslate2：whisper 家族，CPU int8/float32；同一个包 device="cuda"
#    就能跑 GPU 对照，不用换栈。
# 2) sherpa-onnx = onnxruntime 家族：中文 paraformer，与线上 OCR（RapidOCR/onnxruntime）同源，
#    CPU 表现可直接外推，GPU 需另装 CUDA 版轮子（清华源没有，见 README 待办）。
.venv-asr/bin/pip install -q -i "$PIP" --upgrade pip 2>&1 | tail -2
.venv-asr/bin/pip install -i "$PIP" faster-whisper sherpa-onnx soundfile numpy huggingface_hub zhconv av 2>&1 | tail -8
# zhconv：判定要区分"繁体输出"与"识别错误"，简体化只在归一口径里做（见 score.py 双口径）。
# av（PyAV）：线上 parse.py --asr 的解码器，自带 FFmpeg，m4a/aac 手机录音也能解；实验工装仍用 soundfile。
# GPU 已判定不接（M-3：只比 CPU 快 1.13 倍），CUDA 运行库（nvidia-cublas-cu12，527 MB）已从 venv 卸载；
# 若将来要重跑 GPU 腿，按 README 的 M-3 一节手动装轮子 + run-m3.sh 的 LD_LIBRARY_PATH。

echo "== import 自检 + 后端能力 =="
.venv-asr/bin/python - <<'PY'
import importlib
for m in ("faster_whisper", "ctranslate2", "sherpa_onnx", "soundfile", "numpy", "huggingface_hub", "zhconv", "av"):
    mod = importlib.import_module(m)
    print(m, getattr(mod, "__version__", "ok"))
import ctranslate2
print("ct2 cpu compute types:", ctranslate2.get_supported_compute_types("cpu", 0))
try:
    print("ct2 cuda devices:", ctranslate2.get_cuda_device_count())
    print("ct2 cuda compute types:", ctranslate2.get_supported_compute_types("cuda", 0))
except Exception as ex:
    print("ct2 cuda devices: 不可用 ->", type(ex).__name__, str(ex)[:160])
PY

echo "== 版本清单落盘（复现用） =="
.venv-asr/bin/pip freeze 2>/dev/null | grep -iE 'faster-whisper|ctranslate2|sherpa|soundfile|numpy|onnxruntime|huggingface|zhconv|^av==' \
  > tools/asr-eval/requirements.lock.txt
cat tools/asr-eval/requirements.lock.txt
echo "SETUP_DONE"
