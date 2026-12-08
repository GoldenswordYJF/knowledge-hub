#!/usr/bin/env python3
"""判定 OCR 结果：字准率（CER）、关键词命中（检索可用性）、幻觉与吞吐。

CER = 编辑距离 / GT 字符数，只在 exact_transcript 的合成样本上算（GT 是渲染原文）。
真实样本用关键词命中率：命中＝这条正文将来能被搜到，是入库价值的直接指标。
"""

import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent

CJK_OR_ALNUM = re.compile(r"[^0-9a-z\u4e00-\u9fff]")


def norm(s: str) -> str:
    return CJK_OR_ALNUM.sub("", s.lower())


def edit_distance(a: str, b: str) -> int:
    if a == b:
        return 0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def cer(ocr_text: str, gt_text: str) -> float:
    o, g = norm(ocr_text), norm(gt_text)
    return round(edit_distance(o, g) / max(1, len(g)), 4)


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: score.py <results/ocr-*.json> [...]", file=sys.stderr)
        return 2
    gt = json.loads((HERE / "gt.json").read_text(encoding="utf-8"))
    meta = {s["file"]: s for s in gt["samples"]}
    exact_gt = (HERE / "samples" / "E_gt.txt").read_text(encoding="utf-8")

    for arg in sys.argv[1:]:
        data = json.loads(pathlib.Path(arg).read_text(encoding="utf-8"))
        print(f"\n### {pathlib.Path(arg).name}  max_side={data.get('max_side')}")
        for rep in data["reports"]:
            if rep.get("skipped"):
                print(f"- {rep['engine']}: 跳过（{rep['skipped']}）")
                continue
            print(f"\n引擎 {rep['engine']}  冷启动/初始化 {rep['init_ms']} ms")
            print("| 样本 | 类别 | 原图px | 送识px | 单页ms | 峰值RSS MB | 行数 | 字符 | 均置信 | CER | 关键词命中 |")
            print("|---|---|---|---|---|---|---|---|---|---|---|")
            tot_hits = tot_kw = 0
            cers = []
            for r in rep["rows"]:
                f = r["file"]
                m = meta[f]
                kws = m.get("keywords") or []
                hay = norm(r.get("text", ""))
                hits = [k for k in kws if norm(k) in hay]
                tot_hits += len(hits)
                tot_kw += len(kws)
                c = None
                if m.get("exact_transcript"):
                    c = cer(r.get("text", ""), exact_gt)
                    cers.append(c)
                print("| {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {}/{} |".format(
                    f, m["class"], "x".join(map(str, r.get("src_px", []))),
                    "x".join(map(str, r.get("ocr_px", []))), r.get("latency_ms"),
                    r.get("peak_rss_mb"), r.get("lines"), r.get("chars"),
                    r.get("mean_conf"), c if c is not None else "-", len(hits), len(kws)))
            kw_rate = round(tot_hits / max(1, tot_kw), 4)
            avg_cer = round(sum(cers) / len(cers), 4) if cers else None
            no_text = [r for r in rep["rows"] if meta[r["file"]]["class"] == "photo-no-text"]
            halluc = no_text[0]["chars"] if no_text and "chars" in no_text[0] else None
            slow = max((r for r in rep["rows"] if "latency_ms" in r), key=lambda r: r["latency_ms"], default=None)
            print(f"\n汇总：关键词命中率 {tot_hits}/{tot_kw} = {kw_rate:.1%}；"
                  f"合成样本平均 CER {avg_cer if avg_cer is not None else 'n/a'}；"
                  f"无文字照片输出 {halluc} 字符（幻觉）；"
                  f"最慢单页 {slow['file'] if slow else '-'} {slow['latency_ms'] if slow else '-'} ms")
    return 0


if __name__ == "__main__":
    sys.exit(main())
