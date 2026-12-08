#!/usr/bin/env python3
"""把合成短句拼成"会议式长录音"（M-5 用）：句间塞 1.2 s 静音、中间插一段 8 s 长静音、整段跑两轮。

长录音要测的是两件不同的事：识别器单次能吃的长度上限，以及静音段会不会让输出漂移/截断。
GT 就是各短句文本按顺序拼接，静音不留标记。
运行：.venv-asr/bin/python tools/asr-eval/make-long.py
"""

import pathlib

import numpy as np
import soundfile as sf

HERE = pathlib.Path(__file__).resolve().parent
SAMPLES = HERE / "samples"
PARTS = [f"T{i}_{n}" for i, n in
         [(1, "rgmii"), (2, "dam"), (3, "counter_uas"), (4, "numbers"), (5, "mixed_en"),
          (6, "search"), (7, "vision"), (8, "board"), (9, "long")]]
SR = 16000


def main() -> int:
    sr = SR
    chunks, texts = [], []
    for rnd in range(2):
        for i, name in enumerate(PARTS):
            data, sr = sf.read(str(SAMPLES / f"{name}.wav"), dtype="float32")
            chunks.append(data)
            texts.append(str((SAMPLES / f"{name}.txt").read_text(encoding="utf-8").strip()))
            gap = 8.0 if (rnd == 0 and i == len(PARTS) - 1) else 1.2
            chunks.append(np.zeros(int(gap * sr), dtype="float32"))
    out = np.concatenate(chunks)
    dest = SAMPLES / "L1_long3m.wav"
    sf.write(str(dest), out, sr, subtype="PCM_16")
    (SAMPLES / "L1_long3m.txt").write_text("".join(texts), encoding="utf-8")
    print(f"WROTE {dest.name}  {len(out) / sr:.1f}s  GT {sum(len(t) for t in texts)} 字（{len(texts)} 句拼接）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
