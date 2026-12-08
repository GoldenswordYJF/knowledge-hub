#!/usr/bin/env python3
"""RLIMIT_AS 与 RapidOCR 共存下限：按给定 GiB 设限后跑一张真图，报告是否活下来、耗时与 RSS。

用法：.venv-ocr/bin/python tools/ocr-eval/rlimit-probe.py <GiB> <图片>   # GiB=0 表示不设限
每个 GiB 单独起进程（ru_maxrss 是进程级单调量，同进程连测多档会串味）。
"""
import json
import resource
import sys
import time
from pathlib import Path

gib = float(sys.argv[1])
img = Path(sys.argv[2])
if gib > 0:
    limit = int(gib * 1024**3)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))

out = {"gib": gib, "image": img.name}
t0 = time.time()
try:
    from PIL import Image
    from rapidocr_onnxruntime import RapidOCR

    im = Image.open(img)
    im.thumbnail((2000, 2000))
    rgb = im.convert("RGB")
    out["decode_s"] = round(time.time() - t0, 2)
    t1 = time.time()
    engine = RapidOCR()
    out["init_s"] = round(time.time() - t1, 2)
    import numpy as np

    t2 = time.time()
    res, _ = engine(np.asarray(rgb))
    out["ocr_s"] = round(time.time() - t2, 2)
    out["lines"] = len(res or [])
    out["chars"] = sum(len(r[1]) for r in (res or []))
    out["rss_peak_mb"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)
    out["result"] = "OK"
except Exception as err:  # noqa: BLE001
    out["result"] = f"{type(err).__name__}: {str(err)[:160]}"
    out["rss_peak_mb"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)
print(json.dumps(out, ensure_ascii=False))
sys.exit(0 if out["result"] == "OK" else 1)
