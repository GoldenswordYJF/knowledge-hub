#!/usr/bin/env python3
"""扫描 PDF 整册成本实测：逐页栅格化 + OCR，给出"每页秒数 / 整册耗时 / 峰值内存"，
以及"文本层优先、无文本层才 OCR"的混合策略能省掉多少页。

默认只跑前 N 页（--pages），避免把 CPU 打满影响线上服务。
"""

import argparse
import json
import pathlib
import resource
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--pages", type=int, default=12)
    ap.add_argument("--dpi", type=int, default=200)
    ap.add_argument("--max-side", type=int, default=2000)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    import pypdfium2 as pdfium
    from PIL import Image
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR

    doc = pdfium.PdfDocument(args.pdf)
    total = len(doc)

    def page_text(i: int) -> str:
        tp = doc[i].get_textpage()
        try:
            return tp.get_text_bounded()
        finally:
            tp.close()

    need = [i for i in range(total) if len(page_text(i).strip()) < 20]
    print(f"页数 {total}；无文本层/近空白页 {len(need)} 页 -> {need[:15]}")

    t0 = time.perf_counter()
    engine = RapidOCR()
    init_ms = round((time.perf_counter() - t0) * 1000)

    picked = need[: args.pages] if need else list(range(min(args.pages, total)))
    rows = []
    raster_ms = 0
    for i in picked:
        pg = doc[i]
        t = time.perf_counter()
        img = pg.render(scale=args.dpi / 72).to_pil().convert("RGB")
        k = min(1.0, args.max_side / max(img.size))
        if k < 1.0:
            img = img.resize((int(img.width * k), int(img.height * k)), Image.LANCZOS)
        raster_ms += round((time.perf_counter() - t) * 1000)

        t = time.perf_counter()
        result, _ = engine(np.asarray(img))
        ms = round((time.perf_counter() - t) * 1000)
        lines = [(min(p[1] for p in it[0]), it[1]) for it in (result or [])]
        lines.sort(key=lambda r: r[0])
        text = "\n".join(t2 for _, t2 in lines)
        rows.append({"page_no": i + 1, "latency_ms": ms, "lines": len(lines),
                     "chars": len(text.replace("\n", "")), "text_head": text[:160]})
        print(f"p{i+1}: {ms}ms lines={len(lines)} chars={rows[-1]['chars']}", flush=True)

    lat = [r["latency_ms"] for r in rows]
    per_page = round(sum(lat) / max(1, len(lat)) / 1000, 2)
    summary = {
        "pdf": pathlib.Path(args.pdf).name,
        "page_count": total,
        "pages_needing_ocr": len(need),
        "ocr_init_ms": init_ms,
        "sampled": len(rows),
        "ocr_ms_avg": round(sum(lat) / max(1, len(lat))),
        "ocr_ms_max": max(lat) if lat else 0,
        "raster_ms_avg": round(raster_ms / max(1, len(rows))),
        "per_page_seconds": per_page,
        "full_book_minutes_if_all_needed": round(total * per_page / 60, 1),
        "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
        "rows": rows,
    }
    out = pathlib.Path(args.out) if args.out else HERE / "results" / ("pdf-" + pathlib.Path(args.pdf).stem + ".json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"整册若全需 OCR：{total} 页 × {per_page}s ≈ {summary['full_book_minutes_if_all_needed']} 分钟；"
          f"实际只有 {len(need)} 页无文本层")
    print("WROTE", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
