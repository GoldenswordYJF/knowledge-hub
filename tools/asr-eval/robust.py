#!/usr/bin/env python3
"""M-4 鲁棒性（无真值口径）：真实录音没有人工转写，不能算 CER，也不臆造 GT。

改测两件事：
1. 引擎互一致率——paraformer 与 whisper-small 同一条音频的字符级相似度（1 − 归一化编辑距离）。
   一致＝这条音频的转写基本可信；分歧大＝至少一个引擎在方言/带限/中英混上掉链子，值得人工听。
2. 采样率与耗时——8 kHz 电话带靠 run-asr.py 线性重采样到 16k，看它的 rtf 与出字量是否正常。

用法：robust.py <results/asr-A.json> <results/asr-B.json> [--only 子串]
"""

import json
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from score import canon  # noqa: E402


def lev(a: str, b: str) -> int:
    if a == b:
        return 0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def load(path: str) -> dict:
    d = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    return {r["file"]: r for r in d["reports"]}


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    only = ""
    for a in sys.argv[1:]:
        if a.startswith("--only"):
            only = a.split("=", 1)[1] if "=" in a else sys.argv[sys.argv.index(a) + 1]
    a_map, b_map = load(args[0]), load(args[1])
    print(f'{pathlib.Path(args[0]).stem} vs {pathlib.Path(args[1]).stem}')
    print("文件                     s   rtfA   rtfB   字A   字B   互一致")
    tot = []
    for f in sorted(set(a_map) & set(b_map)):
        if only and only not in f:
            continue
        ra, rb = a_map[f], b_map[f]
        if ra.get("error") or rb.get("error"):
            print(f"{f:<22} 报错跳过 A={bool(ra.get('error'))} B={bool(rb.get('error'))}")
            continue
        ca, cb = canon(ra["hyp"], True), canon(rb["hyp"], True)
        agree = 1 - lev(ca, cb) / max(1, max(len(ca), len(cb)))
        tot.append((f, agree))
        print(f"{f:<22}{ra['seconds']:>6.1f}{ra['rtf']:>7.3f}{rb['rtf']:>7.3f}"
              f"{len(ca):>5}{len(cb):>5}{100 * agree:>6.1f}%")
    if tot:
        mean = sum(x[1] for x in tot) / len(tot)
        low = [x[0] for x in tot if x[1] < 0.8]
        print(f"\n平均互一致率 {100 * mean:.1f}%｜低于 80% 需人工听：{', '.join(low) or '无'}")
        print("（真实录音无人工转写，本项只给可信度排序，不给 CER；补 GT 后即可跑 score.py）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
