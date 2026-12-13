# PDF 对象统计：给打印探针判定「空白页/图片是否入 PDF」。
# 用法：.venv-ocr/bin/python tools/pdf-objects.py <pdf>
import json
import sys

import pypdfium2 as pdfium
from pypdfium2 import raw

pdf = pdfium.PdfDocument(sys.argv[1])
out = {"pages": len(pdf), "blank": 0, "images": 0, "texts": 0}
for i in range(len(pdf)):
    objs = list(pdf[i].get_objects())
    if not objs:
        out["blank"] += 1
    for o in objs:
        if o.type == raw.FPDF_PAGEOBJ_IMAGE:
            out["images"] += 1
        elif o.type == raw.FPDF_PAGEOBJ_TEXT:
            out["texts"] += 1
print(json.dumps(out))
