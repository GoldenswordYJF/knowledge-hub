#!/usr/bin/env python3
"""M-5 长音频：paraformer 单次解码 vs silero VAD 分段解码。

paraformer 是非自回归单遍模型，没有 whisper 的 30 s 自切窗，长音频直接灌会崩（实测 311 s：
CER 0.2934、关键词 5/14）。这里用同一个模型只换喂法，量化分段能救回多少。
输出 results/asr-<tag>.json，字段与 run-asr.py 一致，可直接喂 score.py。
"""

import argparse
import json
import pathlib
import time

import numpy as np
import sherpa_onnx
import soundfile as sf

HERE = pathlib.Path(__file__).resolve().parent
VAD_MODEL = HERE / "models" / "vad" / "silero_vad.onnx"
PFORMER = HERE / "models" / "paraformer-zh"


def mono16k(path: pathlib.Path):
    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data[:, 0]
    if sr != 16000:
        n = int(round(len(data) * 16000 / sr))
        data = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data).astype("float32")
        sr = 16000
    return data, sr, len(data) / sr


def make_vad(threshold: float, max_dur: float, min_sil: float, min_sph: float):
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(VAD_MODEL)
    cfg.silero_vad.threshold = threshold
    cfg.silero_vad.min_silence_duration = min_sil
    cfg.silero_vad.min_speech_duration = min_sph
    cfg.silero_vad.max_speech_duration = max_dur
    cfg.silero_vad.window_size = 512
    cfg.sample_rate = 16000
    cfg.debug = False
    return sherpa_onnx.VoiceActivityDetector(cfg)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", default=str(HERE / "samples" / "L1_long3m.wav"))
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--threshold", type=float, default=0.5)
    ap.add_argument("--max-duration", type=float, default=25.0)
    ap.add_argument("--min-silence", type=float, default=0.5)
    ap.add_argument("--min-speech", type=float, default=0.25)
    ap.add_argument("--tag", default="para-vad")
    args = ap.parse_args()

    t0 = time.perf_counter()
    rec = sherpa_onnx.OfflineRecognizer.from_paraformer(
        paraformer=str(PFORMER / "model.int8.onnx"),
        tokens=str(PFORMER / "tokens.txt"),
        num_threads=args.threads,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        debug=False,
        provider="cpu",
    )
    init_ms = round((time.perf_counter() - t0) * 1000, 1)

    path = pathlib.Path(args.audio)
    data, sr, seconds = mono16k(path)

    t1 = time.perf_counter()  # 单次解码（对照组，等价于 run-asr.py 的跑法）
    stream = rec.create_stream()
    stream.accept_waveform(sr, data)
    rec.decode_stream(stream)
    whole = stream.result.text.strip()
    wall_whole = round(time.perf_counter() - t1, 2)

    t2 = time.perf_counter()  # VAD 分段
    vad = make_vad(args.threshold, args.max_duration, args.min_silence, args.min_speech)

    def drain(sink: list) -> None:
        """取出已完成语音段。SpeechSegment 只是内部缓冲的视图，pop/后续喂帧后就失效（实测访问 .samples 直接 bad_alloc），
        所以必须在这里立刻把样本拷成 numpy 再丢弃对象。"""
        while not vad.empty():
            seg = vad.front
            sink.append(np.asarray(seg.samples, dtype=np.float32))
            vad.pop()

    chunks: list = []
    for i in range(0, len(data), 512):
        vad.accept_waveform(data[i:i + 512])  # 本版本 VAD 的采样率取自 config，不再逐帧传
        drain(chunks)
    vad.flush()
    drain(chunks)
    texts = []
    for arr in chunks:
        st = rec.create_stream()
        st.accept_waveform(sr, arr)
        rec.decode_stream(st)
        texts.append(st.result.text.strip())
    wall_vad = round(time.perf_counter() - t2, 2)
    speech_s = round(sum(len(a) / sr for a in chunks), 2)

    rss = 0
    try:
        rss = round(int(pathlib.Path("/proc/self/status").read_text().split("VmHWM:")[1].split()[0]) / 1024)
    except Exception:
        pass

    out = {
        "engine": "paraformer",
        "size": "vad-" + str(args.max_duration),
        "device": "cpu",
        "compute_type": "int8",
        "threads": args.threads,
        "lang": "zh",
        "init_ms": init_ms,
        "audio_total_s": seconds,
        "wall_total_s": wall_vad,
        "peak_rss_mib": rss,
        "vad": {
            "threshold": args.threshold,
            "max_speech_duration": args.max_duration,
            "min_silence_duration": args.min_silence,
            "min_speech_duration": args.min_speech,
            "segments": len(chunks),
            "speech_s": speech_s,
            "seg_s": [round(len(a) / sr, 2) for a in chunks],
            "whole_wall_s": wall_whole,
            "whole_chars": len(whole),
            "vad_wall_s": wall_vad,
            "vad_chars": sum(len(t) for t in texts),
        },
        "reports": [
            {
                "file": path.name,
                "seconds": round(seconds, 2),
                "elapsed_s": wall_vad,
                "rtf": round(wall_vad / max(0.01, seconds), 4),
                "chars": sum(len(t) for t in texts),
                "hyp": "".join(texts),
            }
        ],
    }
    resdir = HERE / "results"
    resdir.mkdir(exist_ok=True)
    fp = resdir / f"asr-{args.tag}.json"
    fp.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"段落 {len(chunks)} 条 语音合计 {speech_s}s｜单次 {wall_whole}s/{len(whole)}字"
          f" 分段 {wall_vad}s/{out['vad']['vad_chars']}字｜init {init_ms}ms rss {rss}MiB")
    print(f"WROTE {fp.relative_to(HERE.parent.parent)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
