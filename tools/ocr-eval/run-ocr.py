#!/usr/bin/env python3
"""OCR 引擎实测（任务 #46）：对样本集逐张跑 RapidOCR(onnxruntime) 与 tesseract，
记录单页耗时、峰值内存、输出字符数与逐行置信度，结果写 JSON 供 score.py 判定。

只在 tools/ocr-eval/ 下运行，不接线上解析器（parse.py 未改动）。
"""

import argparse
import json
import pathlib
import resource
import shutil
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
SAMPLES = HERE / "samples"
OUT_DIR = HERE / "results"

# 送入识别前的最长边上限：PP-OCR 的 det 代价随面积增长，必须量化这一约束。
MAX_SIDE = 2000


def load_rgb(path: pathlib.Path, max_side: int):
    import numpy  # noqa: F401
    from PIL import Image

    img = Image.open(path).convert("RGB")
    w, h = img.size
    k = min(1.0, max_side / max(w, h))
    if k < 1.0:
        img = img.resize((int(w * k), int(h * k)), Image.LANCZOS)
    import numpy as np

    return np.asarray(img), (w, h), img.size


def run_rapid(samples, max_side):
    from rapidocr_onnxruntime import RapidOCR

    t0 = time.perf_counter()
    engine = RapidOCR()
    init_ms = round((time.perf_counter() - t0) * 1000)
    rows = []
    for s in samples:
        p = SAMPLES / s
        try:
            arr, src_size, dst_size = load_rgb(p, max_side)
        except Exception as err:  # noqa: BLE001
            rows.append({"file": s, "error": f"load: {err}"})
            continue
        t0 = time.perf_counter()
        result, _elapse = engine(arr)
        ms = round((time.perf_counter() - t0) * 1000)
        lines = []
        scores = []
        for item in result or []:
            box, text, score = item[0], item[1], float(item[2])
            top = min(pt[1] for pt in box)
            left = min(pt[0] for pt in box)
            lines.append((round(top), round(left), text))
            scores.append(score)
        lines.sort(key=lambda r: (r[0], r[1]))
        rows.append({
            "file": s,
            "src_px": list(src_size),
            "ocr_px": list(dst_size),
            "latency_ms": ms,
            "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
            "lines": len(lines),
            "chars": sum(len(t) for _, _, t in lines),
            "mean_conf": round(sum(scores) / len(scores), 3) if scores else None,
            "text": "\n".join(t for _, _, t in lines),
        })
        print(f"rapid {s} {ms}ms lines={len(lines)} rss={rows[-1]['peak_rss_mb']}MB", flush=True)
    return {"engine": "rapidocr-onnxruntime", "init_ms": init_ms, "max_side": max_side, "rows": rows}


def run_tess(samples, max_side, lang="chi_sim+eng", psm="3"):
    if not shutil.which("tesseract"):
        return {"engine": f"tesseract({lang},psm{psm})", "skipped": "tesseract 未安装"}
    rows = []
    for s in samples:
        p = SAMPLES / s
        try:
            arr, src_size, dst_size = load_rgb(p, max_side)
        except Exception as err:  # noqa: BLE001
            rows.append({"file": s, "error": f"load: {err}"})
            continue
        from PIL import Image

        tmp = pathlib.Path("/tmp/kh-ocr-tess.png")
        Image.fromarray(arr).save(tmp)
        out = pathlib.Path("/tmp/kh-ocr-tess-out")
        t0 = time.perf_counter()
        proc = subprocess.run(
            ["/usr/bin/time", "-f", "%e %M", "tesseract", str(tmp), str(out), "-l", lang, "--psm", psm],
            capture_output=True, text=True,
        )
        ms = round((time.perf_counter() - t0) * 1000)
        tail = proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else ""
        parts = tail.split()
        text = (out.with_suffix(".txt").read_text(encoding="utf-8", errors="replace")
                if out.with_suffix(".txt").exists() else "")
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        rss_mb = round(float(parts[1]) / 1024) if len(parts) > 1 else None
        rows.append({
            "file": s,
            "src_px": list(src_size),
            "ocr_px": list(dst_size),
            "latency_ms": ms,
            "peak_rss_mb": rss_mb,
            "lines": len(lines),
            "chars": sum(len(ln) for ln in lines),
            "mean_conf": None,
            "text": "\n".join(lines),
        })
        print(f"tess {s} {ms}ms lines={len(lines)} rss={rss_mb}MB", flush=True)
    return {"engine": f"tesseract({lang},psm{psm})", "init_ms": 0, "max_side": max_side, "rows": rows}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine", default="both", choices=["both", "rapid", "tess"])
    ap.add_argument("--max-side", type=int, default=MAX_SIDE)
    ap.add_argument("--tag", default="")
    ap.add_argument("--samples", default=None, help="逗号分隔文件名，缺省用 gt.json 全集")
    args = ap.parse_args()

    gt = json.loads((HERE / "gt.json").read_text(encoding="utf-8"))
    samples = ([x.strip() for x in args.samples.split(",")] if args.samples
               else [s["file"] for s in gt["samples"]])
    missing = [s for s in samples if not (SAMPLES / s).is_file()]
    if missing:
        print("缺样本：", missing, file=sys.stderr)
        return 2

    reports = []
    if args.engine in ("both", "rapid"):
        reports.append(run_rapid(samples, args.max_side))
    if args.engine in ("both", "tess"):
        reports.append(run_tess(samples, args.max_side))

    OUT_DIR.mkdir(exist_ok=True)
    tag = f"-{args.tag}" if args.tag else ""
    dest = OUT_DIR / f"ocr-maxside{args.max_side}{tag}.json"
    dest.write_text(json.dumps({"max_side": args.max_side, "reports": reports},
                               ensure_ascii=False, indent=1), encoding="utf-8")
    print("WROTE", dest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
