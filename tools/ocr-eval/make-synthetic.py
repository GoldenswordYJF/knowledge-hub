#!/usr/bin/env python3
"""生成"已知正文"的合成样本（E_*），用于精确字准率（CER）测量。

真实图片的正文靠人工转写，只能给近似 CER；合成样本的 GT 是渲染时用的原文，
可以量化"漏字/错字"。字号与行距刻意覆盖两类：清晰文档级、小字号截图级。
"""

import pathlib
import sys

from PIL import Image, ImageDraw, ImageFont

FONTS = [
    "/mnt/c/Windows/Fonts/msyh.ttc",
    "/mnt/c/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

# 中英混排 + 全角标点 + 数字单位，都是知识库里最常见的正文形态。
LINES = [
    "反无系统试验记录（第三轮）",
    "2026年11月22日 14:30，目标距离 1.2 千米，雷达截面积 0.05 平方米。",
    "干扰功率 20 W 时，链路丢包率由 3.1% 降至 0.4%，端到端时延 87 ms。",
    "结论：光电跟踪与雷达融合后，虚警率控制在千分之二以内。",
    "The control loop latency was measured at 87 ms with a 20 W jammer.",
    "备注：低温（-12℃）下电池容量衰减 18%，需预留 30% 冗余。",
]


def pick_font(size: int) -> ImageFont.FreeTypeFont:
    for p in FONTS:
        if pathlib.Path(p).is_file():
            return ImageFont.truetype(p, size)
    sys.exit("no usable font found")


def render(out: pathlib.Path, size: int, scale: float = 1.0) -> None:
    font = pick_font(int(size))
    probe = Image.new("RGB", (10, 10))
    d = ImageDraw.Draw(probe)
    width = max(int(d.textlength(line, font=font)) for line in LINES) + size * 3
    height = int(size * 1.9) * len(LINES) + size * 2
    img = Image.new("RGB", (width, height), "white")
    d = ImageDraw.Draw(img)
    y = size
    for line in LINES:
        d.text((size, y), line, fill="black", font=font)
        y += int(size * 1.9)
    if scale != 1.0:
        img = img.resize((int(width * scale), int(height * scale)), Image.LANCZOS)
    img.save(out)
    print(f"{out.name} {img.size[0]}x{img.size[1]} font={size}")


if __name__ == "__main__":
    here = pathlib.Path(__file__).resolve().parent / "samples"
    here.mkdir(parents=True, exist_ok=True)
    render(here / "E_doc_28.png", 28)          # 文档级：正文清晰
    render(here / "E_small_16.png", 16)        # 截图级：小字号，最难
    (here / "E_gt.txt").write_text("\n".join(LINES) + "\n", encoding="utf-8")
    print("SYNTH_DONE")
