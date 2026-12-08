#!/usr/bin/env bash
# 候选权重与样本下载（环境准备的一部分，不做测量）。
# 通道实测（check-speed.sh，各取 4 MB）：宿主代理直连 huggingface.co 2.31 MB/s > hf-mirror 1.21 MB/s，
# WSL 内 127.0.0.1:7897 不可达、modelscope 该仓库 resolve 路径返回错误页 ⇒ 首选代理直连，失败自动退回 hf-mirror。
# 断点续传交给 huggingface_hub（.incomplete 临时文件），中断后重跑本脚本即可续；已完成的文件按校验跳过。
# 全部落 tools/asr-eval/{models,samples}/，本目录 .gitignore 已覆盖，不进仓库。
# 运行（WSL 内）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/download-models.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
PY=../../.venv-asr/bin/python
[ -x "$PY" ] || { echo "先跑 setup-env.sh"; exit 1; }
PROXY="${ASR_PROXY:-http://172.29.64.1:7897}"

$PY - "$PROXY" <<'PY'
import os, sys

proxy = sys.argv[1]
jobs = [
    ("Systran/faster-whisper-tiny", "models/whisper/tiny", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"], True),
    ("Systran/faster-whisper-base", "models/whisper/base", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"], True),
    ("Systran/faster-whisper-small", "models/whisper/small", ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"], True),
    ("csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14", "models/paraformer-zh",
     ["model.int8.onnx", "am.mvn", "config.yaml", "tokens.txt"], True),
    ("csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14", "samples", ["test_wavs/*.wav"], True),
    # silero VAD：上游 snakers4/silero-vad 需授权（401）、GitHub release 资产名已变（404），
    # 用带 silero_vad.onnx 的公开镜像仓库（见 check-vad.sh 的可得性探测）
    ("R4kSo1997/sherpa-onnx-silero-vad-v5", "models/vad", ["silero_vad.onnx"], False),
]


def run(endpoint, via_proxy):
    os.environ["HF_ENDPOINT"] = endpoint
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        os.environ.pop(k, None)
    if via_proxy:
        os.environ["HTTPS_PROXY"] = via_proxy
        os.environ["HTTP_PROXY"] = via_proxy
    from huggingface_hub import snapshot_download
    for repo, local, allow, required in jobs:
        try:
            snapshot_download(repo_id=repo, local_dir=local, allow_patterns=allow, max_workers=4)
            print(f"OK    {repo} -> {local}/", flush=True)
        except Exception as ex:
            print(f"{'FAIL' if required else 'WARN'}  {repo}: {type(ex).__name__} {str(ex)[:120]}", flush=True)
            if required:
                raise


try:
    run("https://huggingface.co", proxy)
    print("CHANNEL hf.co via proxy")
except Exception:
    print("退回 hf-mirror 重试（上面 FAIL 的那个包会再试一次）", flush=True)
    run("https://hf-mirror.com", None)
    print("CHANNEL hf-mirror")
PY
rc=$?
[ $rc -ne 0 ] && exit $rc

# 样本改名成 gt.json 里的口径（S_hf_*.wav）
for w in 0 1 2 3-sichuan 4-tianjin 5-henan 6-zh-en 8k; do
  [ -f "samples/test_wavs/$w.wav" ] && mv -f "samples/test_wavs/$w.wav" "samples/S_hf_$w.wav"
done
rm -rf samples/test_wavs

# silero VAD 落位检查（jobs 里是可选任务，取不到只影响 M-5）
[ -s models/vad/silero_vad.onnx ] || echo "WARN  VAD 权重未取到（长音频分段策略属 M-5，不阻塞环境就绪）"

echo "== 合计 =="
du -sh models samples
printf 'MODELS_DONE\n'
