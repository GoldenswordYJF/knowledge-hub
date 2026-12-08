#!/usr/bin/env python3
"""大图内存探针：直接解码 vs PIL draft 预缩放解码，量化峰值 RSS 与耗时差异。

线上约束：上传上限内的一张 5000 万像素手机照片，若整幅解码会占用数百 MB，
和 API/worker 同机时可能触发 OOM。draft 让 JPEG 解码器按 1/2、1/4、1/8 直接出小图。
"""

import pathlib
import resource
import time

HERE = pathlib.Path(__file__).resolve().parent
SAMPLES = HERE / "samples"
MAX_SIDE = 2000


def rss_mb() -> int:
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)


def probe(name: str, use_draft: bool):
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = None  # 实验：记录炸弹保护被关掉时的真实代价
    t0 = time.perf_counter()
    with Image.open(SAMPLES / name) as img:
        if use_draft:
            w, h = img.size
            k = min(1.0, MAX_SIDE / max(w, h))
            if k < 1.0:
                img.draft("RGB", (int(w * k), int(h * k)))
        arr = img.convert("RGB")
        size = arr.size
        data = arr.tobytes()
    decode_ms = round((time.perf_counter() - t0) * 1000)
    import numpy as np

    a = np.frombuffer(data, dtype=np.uint8).reshape(size[1], size[0], 3)
    return a, decode_ms, rss_mb()


def main() -> None:
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR()
    print(f"引擎加载后 RSS {rss_mb()} MB")
    for name in ("A_photo.jpg", "B_small.png"):
        for mode in (False, True):
            arr, ms, rss = probe(name, mode)
            t = time.perf_counter()
            result, _ = engine(arr)
            ocr_ms = round((time.perf_counter() - t) * 1000)
            chars = sum(len(it[1]) for it in (result or []))
            label = "draft" if mode else "full"
            print(f"{name} {label}: 送识 {arr.shape[1]}x{arr.shape[0]} 解码 {ms}ms OCR {ocr_ms}ms "
                  f"峰值RSS {rss}MB 行数 {len(result or [])} 字符 {chars}")


if __name__ == "__main__":
    main()
