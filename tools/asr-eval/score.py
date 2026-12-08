#!/usr/bin/env python3
"""判定 ASR 结果：字准率（CER）、关键词命中（检索可用性）、吞吐与占用。

CER 只在有 `samples/<同名>.txt` 精确转写的样本上算（合成语音的文本即真值；真实录音需人工校对后补，不臆造）；
其余样本看关键词命中率——命中＝这段音频转写出来的正文将来能不能被搜到，是入库价值的直接指标。

比较前两侧都做"数字归一化"（canon）：识别器对同一个数可能写「百分之八十七」也可能写「87%」，
这是文体差异不是识别错误，不归一会把 CER 抬高一大截（首轮实测 T4 因此虚高到 0.46）。
用法：score.py <results/asr-*.json> [...]
"""

import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
CJK_DIG = {"〇": "0", "零": "0", "一": "1", "二": "2", "两": "2", "三": "3",
           "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9"}
CJK_UNIT = {"十": 10, "百": 100, "千": 1000}
NUM_RUN = "[〇零一二三四五六七八九两十百千万亿点]+"


def _digits(s: str) -> str:
    return "".join(CJK_DIG.get(c, c) for c in s)


def _value(s: str) -> str:
    total = sect = num = 0
    for c in s:
        if c in CJK_DIG:
            num = int(CJK_DIG[c])
        elif c in CJK_UNIT:
            sect += (num or 1) * CJK_UNIT[c]
            num = 0
        elif c in "万亿":
            sect = (sect + num) * (10000 if c == "万" else 100000000)
            total += sect
            sect = num = 0
    return str(total + sect + num)


def _conv(run: str) -> str:
    """一段中文数字 → 阿拉伯数字。无位值词（十百千万亿）时按逐位读法，DP83867 这类编号才对。"""
    if "点" in run:
        left, _, right = run.partition("点")
        return (_conv(left) if left else "0") + "." + _digits(right)
    if any(c in run for c in "十百千万亿"):
        return _value(run)
    return _digits(run)


def canon(s: str, fold: bool = False) -> str:
    """比较前归一：小写 → 中文数字转阿拉伯 → 可选简繁归一 → 去掉标点与空白。

    fold=True 才做简繁归一：whisper 会随机输出繁体（「機器視覺產品指南」），而库里全文检索是简体，
    所以繁体既是"文体差异"也是"检索事故"——两个口径都出，不能只报好看的那个。
    """
    s = (s or "").lower()
    s = re.sub(rf"百分之({NUM_RUN}|[0-9]+(?:\.[0-9]+)?)", lambda m: _conv(m.group(1)) + "%", s)
    s = re.sub(rf"({NUM_RUN})", lambda m: _conv(m.group(1)), s)
    s = re.sub(rf"百分之([0-9.]+)", r"\1%", s)
    if fold:
        from zhconv import convert

        s = convert(s, "zh-cn")
    return re.sub(r"[^0-9a-z.%一-鿿]", "", s)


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


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: score.py <results/asr-*.json> [...]", file=sys.stderr)
        return 2
    gt = json.loads((HERE / "gt.json").read_text(encoding="utf-8"))
    meta = {s["file"]: s for s in gt["samples"]}
    # 合成样本的关键词以 tts-texts.json 为唯一来源，避免两处 GT 漂移
    for it in json.loads((HERE / "tts-texts.json").read_text(encoding="utf-8"))["items"]:
        meta[f'{it["id"]}.wav'] = {"keywords": it["keywords"]}

    for arg in sys.argv[1:]:
        data = json.loads(pathlib.Path(arg).read_text(encoding="utf-8"))
        print(f"\n### {pathlib.Path(arg).name}  engine={data['engine']}/{data.get('size', '-')} "
              f"device={data['device']} compute={data['compute_type']} threads={data['threads']}")
        print(f"    冷启动 {data['init_ms']} ms，音频合计 {data['audio_total_s']} s，"
              f"耗时合计 {data['wall_total_s']} s（RTF {data['wall_total_s'] / max(0.01, data['audio_total_s']):.3f}），"
              f"峰值 RSS {data['peak_rss_mib']} MiB")
        cer_raw, cer_fold = [], []
        kw_raw = kw_fold = kw_tot = 0
        for rep in data["reports"]:
            stem = pathlib.Path(rep["file"]).stem
            txt = HERE / "samples" / f"{stem}.txt"
            line = f"  {rep['file']:<24} {rep['seconds']:>7.2f}s rtf={rep['rtf']} chars={rep['chars']}"
            if rep.get("error"):
                print(line + f"  ERROR {rep['error']}")
                continue
            raw, fold = canon(rep["hyp"]), canon(rep["hyp"], True)
            if txt.exists():
                g = txt.read_text(encoding="utf-8")
                gr, gf = canon(g), canon(g, True)
                c_raw = round(edit_distance(raw, gr) / max(1, len(gr)), 4)
                c_fold = round(edit_distance(fold, gf) / max(1, len(gf)), 4)
                cer_raw.append(c_raw)
                cer_fold.append(c_fold)
                line += f" CER={c_raw:.4f}/{c_fold:.4f}"
            kws = meta.get(rep["file"], {}).get("keywords", [])
            if kws:
                # 关键词允许 "a|b" 等价写法（数字/单位文体），命中任一即算
                hit_r = [k for k in kws if any(canon(a) in raw for a in k.split("|"))]
                hit_f = [k for k in kws if any(canon(a, True) in fold for a in k.split("|"))]
                kw_raw += len(hit_r)
                kw_fold += len(hit_f)
                kw_tot += len(kws)
                miss = [k for k in kws if k not in hit_f]
                line += f" 关键词 {len(hit_r)}→{len(hit_f)}/{len(kws)}"
                if miss:
                    line += f" 漏:{'/'.join(miss)}"
            if rep["file"] == "L1_long3m.wav":
                line += "（长音频，另见 M-5 分段对照）"
            print(line)
        if cer_raw:
            print(f"  → 平均 CER 原文口径 {sum(cer_raw) / len(cer_raw):.4f}｜简繁归一 {sum(cer_fold) / len(cer_fold):.4f}"
                  f"（{len(cer_raw)} 条精确转写，数字已归一）")
        if kw_tot:
            print(f"  → 关键词召回 原文口径 {100 * kw_raw / kw_tot:.1f}%｜简繁归一 {100 * kw_fold / kw_tot:.1f}%"
                  f"（{kw_fold}/{kw_tot}）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
