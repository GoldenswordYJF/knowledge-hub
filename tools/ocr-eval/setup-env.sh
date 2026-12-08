#!/usr/bin/env bash
# OCR 可行性实验环境（任务 #46）。与线上解析 venv（.venv-parser）完全隔离，
# 只装到仓库内 .venv-ocr，不进 git；系统侧只加 tesseract 一个对照引擎。
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
PIP="https://pypi.tuna.tsinghua.edu.cn/simple"

echo "== venv =="
[ -x .venv-ocr/bin/python ] || python3 -m venv .venv-ocr
.venv-ocr/bin/python -V

echo "== apt: tesseract（对照引擎，LSTM） =="
sudo -n apt-get install -y -qq tesseract-ocr tesseract-ocr-chi-sim 2>&1 | tail -3
tesseract --version 2>&1 | head -1

echo "== pip: rapidocr(onnxruntime) + 图像/PDF 依赖 =="
# rapidocr 1.3.24 要求 numpy<2 且依赖名为 opencv-python；不钉版本会让解析器回溯到 opencv 5.x 而卡住。
.venv-ocr/bin/pip install -q -i "$PIP" --upgrade pip 2>&1 | tail -2
.venv-ocr/bin/pip install -i "$PIP" \
  "rapidocr-onnxruntime==1.3.24" "onnxruntime==1.20.1" "opencv-python==4.10.0.84" \
  "pillow==10.4.0" "numpy==1.26.4" "pypdfium2==4.30.0" "pypdf==5.1.0" \
  "cryptography==44.0.0" "reportlab==4.2.5" 2>&1 | tail -6

echo "== import 自检 =="
.venv-ocr/bin/python - <<'PY'
import importlib
for m in ("cv2", "numpy", "PIL", "pypdfium2", "pypdf", "reportlab", "onnxruntime", "rapidocr_onnxruntime"):
    mod = importlib.import_module(m)
    print(m, getattr(mod, "__version__", "ok"))
PY
echo "SETUP_DONE"
