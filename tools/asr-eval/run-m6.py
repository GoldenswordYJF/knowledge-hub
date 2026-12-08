#!/usr/bin/env python3
"""M-6 资源护栏：ASR 栈能不能活过 parser 的 RLIMIT_AS。

Worker 解析子进程带地址空间上限（OCR 当年要 ≥12 GiB 才不炸），这里在加载模型前用
resource.setrlimit 把 RLIMIT_AS 设死，看两个引擎各自的最低可用档位。地址空间≠物理内存，
onnxruntime/CT2 会 reserve 大量虚拟地址，所以只能实测，不能按 RSS 推。
复用 run-asr.py 的加载与转写函数，口径与 M-1/M-2 完全一致。

用法：run-m6.py --engine paraformer|whisper --cap-gib 2 [--size small] [--audio wav]
退出码 0=通过，1=被上限打死（打印异常类型）。
"""

import argparse
import importlib.util
import pathlib
import resource
import time

HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("run_asr", HERE / "run-asr.py")
run_asr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run_asr)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine", choices=["paraformer", "whisper"], required=True)
    ap.add_argument("--cap-gib", type=float, required=True)
    ap.add_argument("--size", default="small")
    ap.add_argument("--compute-type", default="int8")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--lang", default="zh")
    ap.add_argument("--audio", default=str(HERE / "samples" / "S_hf_0.wav"))
    args = ap.parse_args()

    if args.cap_gib > 0:  # 0 = 不设限（对照组）；RLIMIT_AS=0 是把地址空间设成 0，不是关闭
        cap = int(args.cap_gib * 1024 ** 3)
        resource.setrlimit(resource.RLIMIT_AS, (cap, cap))

    t0 = time.perf_counter()
    try:
        if args.engine == "whisper":
            m = run_asr.load_whisper(args.size, "cpu", args.compute_type, args.threads)
            hyp = run_asr.transcribe_whisper(m, pathlib.Path(args.audio), args.lang)
        else:
            m = run_asr.load_paraformer("cpu", args.threads)
            hyp = run_asr.transcribe_paraformer(m, pathlib.Path(args.audio), args.lang)
    except BaseException as e:  # noqa: BLE001 - SystemExit/异常都算失败，上限本身可能抛非 Exception
        print(f"FAIL {args.engine} size={args.size} cap={args.cap_gib}GiB "
              f"t={time.perf_counter()-t0:.2f}s {type(e).__name__}: {str(e)[:200]}")
        return 1

    hwm = round(int(pathlib.Path("/proc/self/status").read_text().split("VmHWM:")[1].split()[0]) / 1024)
    print(f"OK   {args.engine} size={args.size} cap={args.cap_gib}GiB "
          f"t={time.perf_counter()-t0:.2f}s hwm={hwm}MiB chars={len(hyp)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
