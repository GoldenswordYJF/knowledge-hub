#!/usr/bin/env python3
"""单模式干净内存探针：每种解码策略在独立进程里跑，避免峰值 RSS 互相污染。

用法: rss-probe.py <file> <full|draft>  —— 由 run-rss-probe.sh 逐个子进程调用。
"""

import json
import resource
import sys
import time


def peak_mb() -> int:
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)


def main() -> int:
    path, mode, max_side = sys.argv[1], sys.argv[2], int(sys.argv[3])
    from PIL import Image
    import numpy as np

    Image.MAX_IMAGE_PIXELS = None
    t0 = time.perf_counter()
    if mode == "full":
        img = Image.open(path).convert("RGB")
        w, h = img.size
        k = min(1.0, max_side / max(w, h))
        if k < 1.0:
            img = img.resize((int(w * k), int(h * k)), Image.LANCZOS)
    elif mode == "draft":
        img = Image.open(path)
        w, h = img.size
        k = min(1.0, max_side / max(w, h))
        if k < 1.0:
            img.draft("RGB", (int(w * k), int(h * k)))
        img = img.convert("RGB")
    else:
        sys.exit("未知模式 " + mode)
    decode_ms = round((time.perf_counter() - t0) * 1000)
    after_decode = peak_mb()
    arr = np.asarray(img)

    from rapidocr_onnxruntime import RapidOCR

    t = time.perf_counter()
    engine = RapidOCR()
    init_ms = round((time.perf_counter() - t) * 1000)
    t = time.perf_counter()
    result, _ = engine(arr)
    ocr_ms = round((time.perf_counter() - t) * 1000)
    chars = sum(len(it[1]) for it in (result or []))
    print(json.dumps({
        "file": path.split("/")[-1], "mode": mode, "max_side": max_side,
        "ocr_input": f"{arr.shape[1]}x{arr.shape[0]}", "decode_ms": decode_ms,
        "init_ms": init_ms, "ocr_ms": ocr_ms, "rss_after_decode_mb": after_decode,
        "rss_peak_mb": peak_mb(), "lines": len(result or []), "chars": chars,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
