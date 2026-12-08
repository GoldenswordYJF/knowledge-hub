#!/usr/bin/env python3
"""内存上限安全性探针：把整幅 5000 万像素照片不缩放直接送识别，
在 RLIMIT_AS 受控上限下复现它会不会打爆同机的 API/worker。

不追求测出真实峰值（那会把 WSL 打到 OOM），只回答"2.5 GiB 够不够"。
"""

import resource
import sys

CAP_GB = float(sys.argv[2]) if len(sys.argv) > 2 else 2.5
resource.setrlimit(resource.RLIMIT_AS, (int(CAP_GB * 1024**3), int(CAP_GB * 1024**3)))

from PIL import Image
import numpy as np

Image.MAX_IMAGE_PIXELS = None
img = Image.open(sys.argv[1]).convert("RGB")
print(f"整幅 {img.size[0]}x{img.size[1]} 送识别，内存上限 {CAP_GB} GiB")

from rapidocr_onnxruntime import RapidOCR

engine = RapidOCR()
try:
    result, _ = engine(np.asarray(img))
    print(f"OK 行数 {len(result or [])} 峰值RSS {round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024)}MB")
except MemoryError as err:
    print(f"MemoryError @ {round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024)}MB: {str(err)[:120]}")
except Exception as err:  # noqa: BLE001
    print(f"{type(err).__name__}: {str(err)[:160]}")
