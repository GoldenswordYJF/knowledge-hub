#!/usr/bin/env python3
"""冒烟用样本生成器：现场生成真实二进制，不把样本文件放进 git。

用法：make_fixtures.py <输出目录>
写出的文件与 parse.py 的分支一一对应：
  doc.pdf   5 页文本层（第 3/5 页各埋唯一词，用于证明页码锚点而非碰巧命中）
  enc.pdf   带打开密码的 PDF  → PASSWORD_PROTECTED
  scan.pdf  无文本层（只画图形）→ OCR_NEEDED
  note.docx 标题层级 + 段落 + 表格
  deck.pptx 3 页幻灯片（第 2 页埋唯一词）
"""

import os
import sys
from pathlib import Path

TOKEN_P3 = "青橙试纸"
TOKEN_P5 = "紫贝钙片"
TOKEN_DOCX = "弦乐校音"
TOKEN_PPTX = "陀螺平衡"

# reportlab 不自带中文字体：按候选路径找一个 TTF/TTC 注册进来；可用 KH_FIXTURE_FONT 显式指定。
# WSL 下 /mnt/c/Windows/Fonts 一般可用；找不到就报错而不是悄悄生成乱码样本。
FONT_CANDIDATES = (
    "/mnt/c/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/System/Library/Fonts/PingFang.ttc",
)


def cjk_font() -> str:
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    env = os.environ.get("KH_FIXTURE_FONT", "").strip()
    for p in ([env] if env else []) + list(FONT_CANDIDATES):
        if not p or not Path(p).is_file():
            continue
        try:
            kw = {"subfontIndex": 0} if p.lower().endswith(".ttc") else {}
            pdfmetrics.registerFont(TTFont("KHFixtureCJK", p, **kw))
            return "KHFixtureCJK"
        except Exception:  # noqa: BLE001 字体损坏/格式不支持就换下一个
            continue
    raise SystemExit("未找到可用中文字体：设置 KH_FIXTURE_FONT 指向 .ttf/.ttc 后重试")


def fill(page, lines, font: str) -> None:
    from reportlab.lib.pagesizes import A4

    page.setFont(font, 12)
    y = A4[1] - 80
    for line in lines:
        page.drawString(60, y, line)
        y -= 24


def pdf_text(path: Path) -> None:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    font = cjk_font()
    bodies = [
        ["封面：知识库二进制解析样本", "用于验证页码锚点与全文抽取。"],
        ["第一章 解析管道", "上传后由解析器抽取正文，再分块嵌入。"],
        [f"第二章 唯一词 {TOKEN_P3} 出现在第三页", "该行只在第 3 页，用于断言 anchor.pageNo=3。"],
        ["第四章 权限", "页面级 none 例外屏蔽整棵子树。"],
        [f"第五章 唯一词 {TOKEN_P5} 出现在第五页", "该行只在第 5 页，用于断言 anchor.pageNo=5。"],
    ]
    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle("kh-fixture")
    for body in bodies:
        fill(c, body, font)
        c.showPage()
    c.save()


def pdf_encrypted(path: Path) -> None:
    from pypdf import PdfWriter
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    font = cjk_font()
    plain = path.with_suffix(".plain.tmp")
    c = canvas.Canvas(str(plain), pagesize=A4)
    fill(c, ["加密样本文本", "这一页不应该被解析成功。"], font)
    c.showPage()
    c.save()
    w = PdfWriter(clone_from=str(plain))
    w.encrypt(user_password="kh-user", owner_password="kh-owner", algorithm="AES-256")
    w.write(str(path))
    plain.unlink()


def pdf_scanned(path: Path) -> None:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    c = canvas.Canvas(str(path), pagesize=A4)
    c.setTitle("kh-scanned")
    for _ in range(3):
        c.setFillGray(0.7)
        c.rect(60, 60, 240, 140, stroke=1, fill=1)
        c.showPage()
    c.save()


def docx_note(path: Path) -> None:
    import docx

    d = docx.Document()
    d.add_heading("乐理与调音", level=1)
    d.add_heading("校音流程", level=2)
    d.add_paragraph(f"参照音叉 {TOKEN_DOCX} 的 442Hz 标准，先校低音弦再校高音弦。")
    d.add_paragraph("十二平均律把八度均分为十二个半音，每个半音频率比为 2 的 12 次方根。")
    t = d.add_table(rows=2, cols=3)
    t.rows[0].cells[0].text = "弦序"
    t.rows[0].cells[1].text = "音名"
    t.rows[0].cells[2].text = "频率"
    t.rows[1].cells[0].text = "1"
    t.rows[1].cells[1].text = "E4"
    t.rows[1].cells[2].text = "329.6"
    d.save(str(path))


def pptx_deck(path: Path) -> None:
    from pptx import Presentation
    from pptx.util import Inches

    pr = Presentation()
    blank = pr.slide_layouts[6]
    for lines in (
        ["检索治理概览", "权限、审批与备份"],
        [f"第二页唯一词 {TOKEN_PPTX}", "该行只在第 2 页，用于断言 slide 锚点。"],
        ["第三页 结论", "混合检索加权限过滤是可落地的最小闭环。"],
    ):
        slide = pr.slides.add_slide(blank)
        y = 1.0
        for line in lines:
            box = slide.shapes.add_textbox(Inches(1), Inches(y), Inches(8), Inches(0.8))
            box.text_frame.text = line
            y += 1.2
    pr.save(str(path))


def main() -> int:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    pdf_text(out / "doc.pdf")
    pdf_encrypted(out / "enc.pdf")
    pdf_scanned(out / "scan.pdf")
    docx_note(out / "note.docx")
    pptx_deck(out / "deck.pptx")
    for p in sorted(out.iterdir()):
        print(f"{p.name} {p.stat().st_size}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
