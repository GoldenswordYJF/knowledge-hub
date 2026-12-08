#!/usr/bin/env python3
"""汇总 results/asr-*.json 的吞吐与占用（M-2/M-3 用），准确率仍由 score.py 出。

表头字段直接来自测量脚本写入的 JSON，不在这里二次计算口径：
RTF = 转写合计耗时 / 音频合计时长（含模型只加载一次，冷启动另列）。
用法：summarize.py [results 目录]
"""

import glob
import json
import pathlib
import sys

d = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).parent / "results")
rows = []
for f in sorted(glob.glob(str(d / "asr-*.json"))):
    j = json.loads(pathlib.Path(f).read_text(encoding="utf-8"))
    tag = pathlib.Path(f).stem.replace("asr-", "")
    if tag.startswith("smoke"):
        continue
    err = sum(1 for r in j["reports"] if r.get("error"))
    rows.append((
        tag, f'{j["engine"]}/{j.get("size", "-")}', j["device"], j["compute_type"],
        j["threads"], j["init_ms"], len(j["reports"]), j["audio_total_s"],
        j["wall_total_s"], j["wall_total_s"] / max(0.01, j["audio_total_s"]),
        j["peak_rss_mib"], err,
    ))

hdr = ("tag", "模型", "设备", "量化", "线程", "冷启动ms", "条数", "音频s", "耗时s", "RTF", "RSS_MiB", "报错")
w = [max(len(str(h)), max((len(str(r[i])) for r in rows), default=0)) for i, h in enumerate(hdr)]
print(" ".join(str(h).ljust(w[i]) for i, h in enumerate(hdr)))
for r in rows:
    vals = list(r)
    vals[8] = round(vals[8], 2)
    vals[9] = round(vals[9], 4)
    print(" ".join(str(v).ljust(w[i]) for i, v in enumerate(vals)))
print(f"\n共 {len(rows)} 组（音频合计同集，RTF 越小越快；报错=转写抛异常的条数）")
