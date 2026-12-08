#!/usr/bin/env python3
"""文本层回归对照：A=不开 OCR 的产物，B=开 OCR 的产物。

断言 A 里有文本层的每一页，在 B 里逐字相同（OCR 只应填空白页）；顺带报告 B 补了几页。
用法：cmp-pages.py <A.json> <B.json>   # 不一致时退出码 1
"""
import json
import sys

TEXT_LAYER_MIN = 20  # 与 parse.py 的选页口径一致


def main() -> int:
    a = json.load(open(sys.argv[1], encoding="utf-8"))
    b = json.load(open(sys.argv[2], encoding="utf-8"))
    by_no = {p.get("page_no"): p["text"] for p in b["pages"]}
    kept = filled = 0
    bad = []
    for p in a["pages"]:
        no = p.get("page_no")
        if len(p["text"]) >= TEXT_LAYER_MIN:
            if by_no.get(no) != p["text"]:
                bad.append(no)
            kept += 1
        elif by_no.get(no):
            filled += 1
    if bad:
        print(f"DIFF 有文本层的页被改动：{bad[:10]}（共 {len(bad)} 页）")
        return 1
    print(f"SAME 文本层 {kept} 页逐字一致，OCR 另补 {filled} 页")
    return 0


if __name__ == "__main__":
    sys.exit(main())
