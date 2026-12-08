#!/usr/bin/env python3
"""文本抽取 CLI（设计 3.3.4 / 验收 7.7 第 2 行）。

用法：parse.py --input <文件> --output <json> [--format pdf|docx|pptx|image|音频扩展名] [--ocr] [--asr]
      parse.py --batch <清单.json> --output <json>     # 一次进程内识别多张图，见 run_batch

约定：结果一律写文件，stdout 只输出一行摘要。解析产物可能到几十 MB（数百页 PDF），
走 stdout 会被调用方的缓冲区截断，故由 Node 侧读回 --output 指定的 JSON。

输出契约 kh-parse-v1：
  { "schema": "kh-parse-v1", "format": "pdf",
    "pages": [ { "page_no": 1, "text": "..." } ],     // docx 无页概念时为单条且不带 page_no
    "warnings": [ "OCR_NEEDED" ], "meta": { "page_count": 5 } }

终端错误（重试也不会变好）以 kh-parse-error: 前缀写 stdout 并退出码 3：
  PASSWORD_PROTECTED / UNSUPPORTED_FORMAT / PARSE_FAILED / ASR_ENV_MISSING / ASR_MODEL_MISSING / ASR_TOO_LONG

`--ocr` 只在 Node 侧 `KH_OCR=1` 时下发：PDF 仅对无文本层的页调用，图片整张识别。
识别器装在独立解释器（`.venv-ocr`），由调用方用 KH_OCR_PY 指定，本脚本只 import 得起才干活。
识别失败不影响其余页：整份产物只追加一次 `OCR_FAILED`；超出 `--ocr-max-pages` 追加 `OCR_LIMITED`。

`--asr` 只在 Node 侧 `KH_ASR=1` 时下发：音频用 paraformer-zh int8 + silero VAD 分段转写，
解释器由 KH_ASR_PY/.venv-asr 指定。每个语音段一页（page_no 即段序），段首缀 `[mm:ss–mm:ss]`
便于回跳；无语音时 pages 为空并告警 `ASR_EMPTY`。超长音频直接报 ASR_TOO_LONG（`--asr-max-seconds`）。
"""

import argparse
import json
import re
import sys
import time
from pathlib import Path

TERMINAL = 3
TERMINAL_CODES = ("PASSWORD_PROTECTED", "UNSUPPORTED_FORMAT", "PARSE_FAILED")


def fail(code: str, message: str) -> "None":
    print(f"kh-parse-error: {code} {message[:300]}")
    sys.exit(TERMINAL)


def detect(fmt: str | None, path: Path) -> str:
    if fmt:
        return fmt
    return path.suffix.lower().lstrip(".")


def norm(text: str) -> str:
    """去页眉页脚式的连字噪音：压缩空白但保留段落空行分块。"""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.splitlines()]
    out: list[str] = []
    for ln in lines:
        if ln == "" and (not out or out[-1] == ""):
            continue
        out.append(ln)
    return "\n".join(out).strip()


def parse_pdf(path: Path) -> dict:
    # 许可：pypdf(BSD-3) 只做加密判定与元数据，pypdfium2(Apache-2.0 + PDFium BSD-3) 抽文本。
    # 空用户密码的权限加密（只限制打印/复制）沿用旧行为：允许打开，不当作密码保护。
    import pypdf
    import pypdfium2 as pdfium

    try:
        reader = pypdf.PdfReader(str(path))
    except Exception as err:  # noqa: BLE001
        fail("PARSE_FAILED", f"open: {err}")
    if reader.is_encrypted:
        try:
            unlocked = bool(reader.decrypt(""))
        except Exception:  # noqa: BLE001
            unlocked = False
        if not unlocked:
            fail("PASSWORD_PROTECTED", "PDF 需要打开密码，请上传密码版或转为可复制文本")
    try:
        info = reader.metadata
        title = (info.title or "") if info else ""
    except Exception:  # noqa: BLE001
        title = ""

    doc = None
    try:
        doc = pdfium.PdfDocument(str(path))
        pages = []
        for i in range(len(doc)):
            tp = doc[i].get_textpage()
            pages.append({"page_no": i + 1, "text": norm(tp.get_text_bounded())})
            tp.close()
    except Exception as err:  # noqa: BLE001
        fail("PARSE_FAILED", f"open: {err}")
    finally:
        if doc is not None:
            doc.close()
    return pages, {"page_count": len(pages), "title": title}


# ---------------- OCR（可选增强，缺省关闭；参数取自 tools/ocr-eval 的实测） ----------------

OCR_MAX_SIDE = 2000  # 送识别的最长边：降到 1200 时小字命中 7/10→0/10，升到 2500 不涨命中只涨开销
OCR_DPI = 200  # PDF 栅格：实测够清且单页 ~2.5 s
TEXT_LAYER_MIN = 20  # 少于这么多字符视为无文本层（与 eval 的选页口径一致）
OCR_IMAGE_FMTS = ("png", "jpg", "jpeg", "webp", "tif", "tiff", "bmp")

_engine: dict = {"obj": None, "dead": False}


class OcrUnavailable(Exception):
    pass


def ocr_array(arr) -> str:
    """识别一幅 RGB 数组。识别器 import 不起或引擎报错都抛 OcrUnavailable，由调用方收敛成一条告警。"""
    if _engine["dead"]:
        raise OcrUnavailable("识别器不可用")
    try:
        if _engine["obj"] is None:
            from rapidocr_onnxruntime import RapidOCR  # noqa: PLC0415

            _engine["obj"] = RapidOCR()
        result, _elapse = _engine["obj"](arr)  # 第二项是各阶段耗时，不是错误；失败一律以异常抛出
    except Exception as ex:  # noqa: BLE001
        _engine["dead"] = True
        raise OcrUnavailable(str(ex)) from ex
    lines = [(min(p[1] for p in it[0]), it[1]) for it in (result or [])]
    lines.sort(key=lambda r: r[0])
    return norm("\n".join(t for _, t in lines))


def clamp_side(img, max_side: int = OCR_MAX_SIDE):
    from PIL import Image

    k = min(1.0, max_side / max(img.size))
    return img if k >= 1.0 else img.resize((int(img.width * k), int(img.height * k)), Image.LANCZOS)


def ocr_image_file(path: Path) -> str:
    """整张图片：解码即限幅（JPEG 用 draft 预缩放，实测 59 MB 对 416 MB），再识别。"""
    import numpy as np
    from PIL import Image

    with Image.open(path) as im:
        im.draft("RGB", (OCR_MAX_SIDE, OCR_MAX_SIDE))
        im.thumbnail((OCR_MAX_SIDE, OCR_MAX_SIDE), Image.LANCZOS)
        arr = np.asarray(im.convert("RGB"))
    return ocr_array(arr)


def ocr_pdf_page(page) -> str:
    import numpy as np

    scale = OCR_DPI / 72  # PDF 页面单位是 1/72 英寸，scale=dpi/72 即目标分辨率
    img = page.render(scale=scale).to_pil().convert("RGB")
    return ocr_array(np.asarray(clamp_side(img)))


def parse_image(path: Path) -> dict:
    text = ocr_image_file(path)
    return [{"page_no": 1, "text": text}], {"ocr_chars": len(text)}


def run_batch(manifest: Path, out: Path) -> int:
    """一次进程内识别多张图（纯图页正文图）。引擎只初始化一次——每图一进程会把
    RapidOCR 的加载开销乘上图数（实测 92 图/页 × ~1.5 s 载入）。
    清单：{"items":[{"id":"...","path":"/abs/in.png","format":"png"}]}
    输出：{"schema":"kh-ocr-batch-v1","results":[{"id","text","chars","error"}],"meta":{...}}
    单图失败只污染那一条结果，其余继续；调用方按 error 降级，不让整页摄取失败。
    """
    spec = json.loads(manifest.read_text(encoding="utf-8"))
    items = spec.get("items") or []
    results = []
    for it in items:
        iid = str(it.get("id") or "")
        path = Path(str(it.get("path") or ""))
        fmt = str(it.get("format") or "").lower()
        if not iid or not path.is_file():
            results.append({"id": iid, "text": "", "chars": 0, "error": "INPUT_MISSING"})
            continue
        if fmt not in OCR_IMAGE_FMTS:
            results.append({"id": iid, "text": "", "chars": 0, "error": f"UNSUPPORTED_FORMAT:{fmt}"})
            continue
        try:
            text = ocr_image_file(path)
            results.append({"id": iid, "text": text, "chars": len(text), "error": None})
        except OcrUnavailable as ex:
            results.append({"id": iid, "text": "", "chars": 0, "error": f"OCR_UNAVAILABLE:{str(ex)[:120]}"})
        except Exception as ex:  # noqa: BLE001 解码炸了的图不该拖垮同页其余图
            results.append({"id": iid, "text": "", "chars": 0, "error": f"OCR_FAILED:{str(ex)[:120]}"})
    ok = [r for r in results if not r["error"] and r["chars"]]
    out.write_text(
        json.dumps(
            {
                "schema": "kh-ocr-batch-v1",
                "results": results,
                "meta": {"requested": len(items), "hit": len(ok), "chars": sum(r["chars"] for r in ok)},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    print(f"kh-ocr-batch-ok requested={len(items)} hit={len(ok)} chars={sum(r['chars'] for r in ok)}")
    return 0


def ocr_pdf_pages(path: Path, pages: list[dict], meta: dict, max_pages: int) -> list[str]:
    """只对无文本层的页补 OCR（原地改 pages），逐页失败不影响其余页；返回额外告警。"""
    import pypdfium2 as pdfium

    warnings: list[str] = []
    todo = [i for i, p in enumerate(pages) if len(p["text"]) < TEXT_LAYER_MIN]
    picked, skipped = todo[:max_pages], max(0, len(todo) - max_pages)
    done = 0
    failed = False
    doc = None
    try:
        doc = pdfium.PdfDocument(str(path))
        for i in picked:
            try:
                pages[i]["text"] = ocr_pdf_page(doc[i])
                done += 1
            except OcrUnavailable:
                failed = True
                break
            except Exception:  # noqa: BLE001 单页栅格失败不拖垮其余页
                failed = True
    except Exception:  # noqa: BLE001 打不开就只能整份标记识别失败
        failed = True
    finally:
        if doc is not None:
            doc.close()
    if failed:
        warnings.append("OCR_FAILED")
    if skipped:
        warnings.append("OCR_LIMITED")
    meta["ocr_pages_done"] = done
    meta["ocr_pages_skipped"] = skipped
    return warnings


# ---------------- ASR（可选增强，缺省关闭；参数取自 tools/asr-eval 的 M-1…M-7 实测） ----------------

ASR_AUDIO_FMTS = ("wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "webm")
ASR_RATE = 16000
# 单线程 RTF 0.098（10 倍实时）已够用，不抢 CPU；VAD 参数对结果不敏感（0.0160–0.0185），取中间值。
ASR_VAD = {"threshold": 0.5, "min_silence": 0.5, "min_speech": 0.25, "max_speech": 25.0, "window": 512}


def asr_models_dir() -> Path:
    return Path(__file__).resolve().parents[2] / "tools" / "asr-eval" / "models"


def decode_audio(path: Path):
    """任意容器 → 16 kHz 单声道 float32。PyAV 自带 FFmpeg，m4a/aac 手机录音也能解；
    解码失败是终端错误，重试不会变好。"""
    try:
        import av
    except Exception as err:  # noqa: BLE001
        fail("ASR_ENV_MISSING", f"av 不可用：{err}")
    import numpy as np

    parts = []
    try:
        with av.open(str(path)) as container:
            stream = container.streams.audio[0]
            resampler = av.AudioResampler(format="flt", layout="mono", rate=ASR_RATE)
            for frame in container.decode(stream):
                for out in resampler.resample(frame):
                    parts.append(out.to_ndarray().reshape(-1))
            for out in resampler.resample(None):
                parts.append(out.to_ndarray().reshape(-1))
    except Exception as err:  # noqa: BLE001
        fail("PARSE_FAILED", f"音频解码失败：{err}")
    if not parts:
        fail("PARSE_FAILED", "音频解码为空")
    return np.concatenate(parts).astype("float32")


def _ts(sec: float) -> str:
    m, s = divmod(int(round(sec)), 60)
    h, m = divmod(m, 60)
    return f"{h:d}:{m:02d}:{s:02d}" if h else f"{m:d}:{s:02d}"


def parse_audio(path: Path, models: Path, max_seconds: float) -> dict:
    """paraformer-zh int8 + silero VAD：每个语音段一页，段首缀时间偏移。"""
    import numpy as np
    import sherpa_onnx

    pf, vad_path = models / "paraformer-zh", models / "vad" / "silero_vad.onnx"
    if not (pf / "model.int8.onnx").is_file() or not (pf / "tokens.txt").is_file() or not vad_path.is_file():
        fail("ASR_MODEL_MISSING", f"权重缺失：{models}")

    data = decode_audio(path)
    duration = len(data) / ASR_RATE
    if max_seconds > 0 and duration > max_seconds:
        fail("ASR_TOO_LONG", f"{duration:.0f}s 超过上限 {max_seconds:.0f}s，请先切片")

    t0 = time.perf_counter()
    rec = sherpa_onnx.OfflineRecognizer.from_paraformer(
        paraformer=str(pf / "model.int8.onnx"),
        tokens=str(pf / "tokens.txt"),
        num_threads=1,
        sample_rate=ASR_RATE,
        feature_dim=80,
        decoding_method="greedy_search",
        debug=False,
        provider="cpu",
    )
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(vad_path)
    cfg.silero_vad.threshold = ASR_VAD["threshold"]
    cfg.silero_vad.min_silence_duration = ASR_VAD["min_silence"]
    cfg.silero_vad.min_speech_duration = ASR_VAD["min_speech"]
    cfg.silero_vad.max_speech_duration = ASR_VAD["max_speech"]
    cfg.silero_vad.window_size = ASR_VAD["window"]
    cfg.sample_rate = ASR_RATE
    cfg.debug = False
    vad = sherpa_onnx.VoiceActivityDetector(cfg)

    segs: list = []

    def drain() -> None:
        # SpeechSegment 是内部缓冲的视图，pop/继续喂帧即失效，必须立刻拷出样本。
        while not vad.empty():
            seg = vad.front
            segs.append((int(seg.start), np.asarray(seg.samples, dtype=np.float32)))
            vad.pop()

    for i in range(0, len(data), ASR_VAD["window"]):
        vad.accept_waveform(data[i:i + ASR_VAD["window"]])
        drain()
    vad.flush()
    drain()

    pages = []
    for start, arr in segs:
        st = rec.create_stream()
        st.accept_waveform(ASR_RATE, arr)
        rec.decode_stream(st)
        text = norm(st.result.text.strip())
        if not text:
            continue
        begin, end = start / ASR_RATE, (start + len(arr)) / ASR_RATE
        pages.append({"page_no": len(pages) + 1, "text": f"[{_ts(begin)}–{_ts(end)}] {text}"})
    meta = {
        "duration_s": round(duration, 2),
        "segments": len(pages),
        "speech_s": round(sum(len(a) for _, a in segs) / ASR_RATE, 2),
        "asr_ms": round((time.perf_counter() - t0) * 1000),
        "engine": "paraformer-zh-int8",
    }
    return pages, meta


def parse_docx(path: Path) -> dict:
    import docx

    try:
        d = docx.Document(str(path))
    except Exception as err:  # noqa: BLE001
        fail("PARSE_FAILED", f"docx: {err}")
    parts: list[str] = []
    for p in d.paragraphs:
        text = p.text.strip()
        if not text:
            continue
        style = (p.style.name or "").lower() if p.style is not None else ""
        m = re.match(r"heading (\d)|标题 (\d)", style)
        if m:
            level = int(m.group(1) or m.group(2))
            parts.append("#" * min(6, max(1, level)) + " " + text)
        elif style.startswith("title"):
            parts.append("# " + text)
        else:
            parts.append(text)
    for t in d.tables:
        rows = [["".join(c.text.split()) for c in r.cells] for r in t.rows]
        if not rows:
            continue
        parts.append("| " + " | ".join(rows[0]) + " |")
        parts.append("|" + "|".join([" --- "] * len(rows[0])) + "|")
        for r in rows[1:]:
            parts.append("| " + " | ".join(r) + " |")
    body = norm("\n\n".join(parts))
    return [{"page_no": None, "text": body}], {"paragraph_count": len(parts)}


def parse_pptx(path: Path) -> dict:
    import pptx

    try:
        pr = pptx.Presentation(str(path))
    except Exception as err:  # noqa: BLE001
        fail("PARSE_FAILED", f"pptx: {err}")
    pages = []
    for i, slide in enumerate(pr.slides):
        texts: list[str] = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    run = "".join(r.text for r in para.runs).strip()
                    if run:
                        texts.append(run)
        pages.append({"page_no": i + 1, "text": norm("\n\n".join(texts))})
    return pages, {"slide_count": len(pages)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=None)
    ap.add_argument("--output", required=True)
    ap.add_argument("--batch", default=None, help="清单 JSON，一次进程内识别多张图（纯图页 OCR），见 run_batch")
    ap.add_argument("--format", default=None)
    ap.add_argument("--ocr", action="store_true", help="无文本层页面/图片走 RapidOCR（由 KH_OCR=1 下发）")
    ap.add_argument("--ocr-max-pages", type=int, default=50, help="单份文档最多识别多少页")
    ap.add_argument("--asr", action="store_true", help="音频走 paraformer+VAD 转写（由 KH_ASR=1 下发）")
    ap.add_argument("--asr-max-seconds", type=float, default=3600.0, help="单份音频时长上限，超限终端报错")
    ap.add_argument("--asr-models", default="", help="ASR 权重目录，缺省 tools/asr-eval/models")
    args = ap.parse_args()

    if args.batch:
        return run_batch(Path(args.batch), Path(args.output))
    if not args.input:
        fail("PARSE_FAILED", "需要 --input 或 --batch")

    src = Path(args.input)
    if not src.is_file():
        fail("PARSE_FAILED", f"input not found: {src.name}")

    fmt = detect(args.format, src)
    handlers = {"pdf": parse_pdf, "docx": parse_docx, "pptx": parse_pptx}
    if fmt in OCR_IMAGE_FMTS:
        if not args.ocr:
            fail("UNSUPPORTED_FORMAT", f"未接入解析器：{fmt}")
        pages, meta = parse_image(src)
    elif fmt in ASR_AUDIO_FMTS:
        if not args.asr:
            fail("UNSUPPORTED_FORMAT", f"未接入解析器：{fmt}")
        models = Path(args.asr_models) if args.asr_models else asr_models_dir()
        pages, meta = parse_audio(src, models, args.asr_max_seconds)
    elif fmt in handlers:
        pages, meta = handlers[fmt](src)
    else:
        fail("UNSUPPORTED_FORMAT", f"未接入解析器：{fmt}")

    warnings: list[str] = []
    if args.ocr and fmt == "pdf":
        warnings += ocr_pdf_pages(src, pages, meta, args.ocr_max_pages)
    if fmt in ("pdf", "pptx") and not any(p["text"] for p in pages):
        # 仍无文本层：按设计只做描述检索（F-11）。开了 OCR 还空白说明识别失败或页面确无字。
        warnings.append("OCR_NEEDED")
    if fmt in ASR_AUDIO_FMTS and not any(p["text"] for p in pages):
        warnings.append("ASR_EMPTY")

    doc = {
        "schema": "kh-parse-v1",
        "format": fmt,
        "pages": [{k: v for k, v in p.items() if v is not None} for p in pages],
        "warnings": warnings,
        "meta": meta,
    }
    Path(args.output).write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    chars = sum(len(p["text"]) for p in pages)
    print(f"kh-parse-ok {fmt} units={len(pages)} chars={chars} warnings={','.join(warnings) or '-'}")
    return 0


if __name__ == "__main__":
    # 解析器直接吃整份文档，压缩炸弹式 PDF 会撑爆内存；上限按 2 GiB 硬止。
    # 识别分支例外：onnxruntime 要预留大段虚拟地址，实测 8 GiB 以下不是挂死就是分配失败，
    # 12 GiB 起才跑通（峰值 RSS 只有 650–780 MB）。故开 OCR 时放宽到 16 GiB，
    # 内存靠"解码即限幅 + 逐页识别 + 调用方并发 1"约束，超时由 Node 侧 SIGKILL 兜底。
    # ASR 不放开：paraformer 在 2 GiB 档实测通过（峰值 RSS 462 MiB），VAD 逐段喂不屯整段。
    import resource

    gib = 16 if ("--ocr" in sys.argv or "--batch" in sys.argv) else 2
    resource.setrlimit(resource.RLIMIT_AS, (gib * 1024**3, gib * 1024**3))
    sys.exit(main())
