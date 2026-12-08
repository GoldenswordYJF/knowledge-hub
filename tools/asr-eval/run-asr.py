#!/usr/bin/env python3
"""ASR 实测工装（任务：环境准备；性能与准确率检测等通知再跑，见本目录 README.md）。

对 samples/ 里的音频逐条转写，记录冷启动、时长、耗时、RTF、峰值内存与假设文本，
结果写 JSON 供 score.py 判定。模型只加载一次，CPU 与 CUDA 用同一套代码换开关：

  .venv-asr/bin/python tools/asr-eval/run-asr.py --engine whisper --size small --device cpu --compute-type int8
  .venv-asr/bin/python tools/asr-eval/run-asr.py --engine whisper --size small --device cuda --compute-type float16
  .venv-asr/bin/python tools/asr-eval/run-asr.py --engine paraformer --device cpu

与 OCR 实验同一约束：只在 tools/asr-eval/ 下运行，线上 apps/ 与 tools/parser/ 不改动。
"""

import argparse
import glob
import json
import pathlib
import resource
import subprocess
import time

HERE = pathlib.Path(__file__).resolve().parent
MODELS = HERE / "models"
RESULTS = HERE / "results"


def gpu_used_mib() -> int | None:
    """显存占用（MiB）。nvidia-smi 在 WSL 里可见宿主 GPU；拿不到就返回 None，不影响主流程。"""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
        ).stdout.strip().splitlines()
        return int(out[0]) if out else None
    except Exception:
        return None


def load_whisper(size: str, device: str, compute_type: str, threads: int):
    from faster_whisper import WhisperModel

    local = MODELS / "whisper" / size
    return WhisperModel(
        str(local) if (local / "model.bin").exists() else size,
        device=device,
        compute_type=compute_type,
        cpu_threads=threads,
    )


def transcribe_whisper(model, path: pathlib.Path, lang: str) -> str:
    segs, _info = model.transcribe(str(path), language=lang or None, beam_size=5, vad_filter=False)
    return "".join(s.text for s in segs).strip()


def load_paraformer(device: str, threads: int):
    import sherpa_onnx

    d = MODELS / "paraformer-zh"
    provider = "cuda" if device == "cuda" else "cpu"
    return sherpa_onnx.OfflineRecognizer.from_paraformer(
        paraformer=str(d / "model.int8.onnx"),
        tokens=str(d / "tokens.txt"),
        num_threads=threads,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        debug=False,
        provider=provider,
    )


def load_mono16k(path: pathlib.Path):
    """读单声道 float32；非 16 kHz 一律线性重采样到 16k（paraformer 只吃 16k）。

    8k 电话带宽上行到 16k 用线性插值（不做抗镜像滤波）——它只用来测带限鲁棒性，不追求保真。
    """
    import numpy as np
    import soundfile as sf

    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr == 16000:
        return data, None
    n = int(round(len(data) * 16000 / sr))
    out = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data).astype("float32")
    return out, sr


def transcribe_paraformer(model, path: pathlib.Path, lang: str) -> str:
    data, _from = load_mono16k(path)
    stream = model.create_stream()
    stream.accept_waveform(16000, data)
    model.decode_stream(stream)
    return stream.result.text.strip()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine", choices=["whisper", "paraformer"], required=True)
    ap.add_argument("--size", default="small", help="whisper 模型：tiny|base|small|（下载后）large-v3")
    ap.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    ap.add_argument("--compute-type", default="int8", help="whisper/CT2：int8|float32|float16|int8_float16")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--lang", default="zh", help="whisper 语言；paraformer 忽略")
    ap.add_argument("--audio", default=str(HERE / "samples"), help="wav 文件或目录")
    ap.add_argument("--tag", default="", help="结果文件名后缀，默认由参数拼")
    args = ap.parse_args()

    root = pathlib.Path(args.audio)
    files = sorted(root.glob("*.wav")) if root.is_dir() else [root]
    if not files:
        raise SystemExit(f"没有 wav：{args.audio}")

    t0 = time.perf_counter()
    if args.engine == "whisper":
        model = load_whisper(args.size, args.device, args.compute_type, args.threads)
        run = lambda p: transcribe_whisper(model, p, args.lang)  # noqa: E731
    else:
        model = load_paraformer(args.device, args.threads)
        run = lambda p: transcribe_paraformer(model, p, args.lang)  # noqa: E731
    init_ms = round((time.perf_counter() - t0) * 1000)

    import soundfile as sf

    rows = []
    tag = args.tag or f"{args.engine}-{args.size if args.engine == 'whisper' else 'zh'}-{args.device}-{args.compute_type if args.engine == 'whisper' else 'int8'}-t{args.threads}"
    out = RESULTS / f"asr-{tag}.json"
    RESULTS.mkdir(exist_ok=True)

    def dump() -> None:
        out.write_text(json.dumps({
            "engine": args.engine, "size": args.size, "device": args.device,
            "compute_type": args.compute_type, "threads": args.threads, "lang": args.lang,
            "init_ms": init_ms,
            "audio_total_s": round(sum(r["seconds"] for r in rows), 2),
            "wall_total_s": round(sum(r["elapsed_s"] for r in rows), 2),
            "peak_rss_mib": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
            "reports": rows,
        }, ensure_ascii=False, indent=1), encoding="utf-8")

    for f in files:
        info = sf.info(str(f))
        dur = round(info.frames / info.samplerate, 3)
        t1 = time.perf_counter()
        try:
            hyp = run(f)
            err = None
        except Exception as ex:
            hyp, err = None, f"{type(ex).__name__}: {str(ex)[:200]}"
        el = round(time.perf_counter() - t1, 3)
        rows.append({
            "file": f.name, "seconds": dur, "elapsed_s": el,
            "rtf": round(el / dur, 4) if dur else None,
            "chars": len(hyp or ""), "hyp": hyp, "error": err,
            "src_rate": info.samplerate,
            "gpu_used_mib": gpu_used_mib() if args.device == "cuda" else None,
        })
        dump()  # 每条落一次盘：中途被杀也留得住已有结果
        print(f"{f.name:<24} {dur:>8.2f}s  {el:>7.2f}s  rtf={rows[-1]['rtf']}  {err or hyp[:60]}")

    print(f"\nWROTE {out.relative_to(HERE)}  init={init_ms}ms  rss={resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024}MiB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
