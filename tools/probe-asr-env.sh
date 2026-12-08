#!/usr/bin/env bash
# ASR 环境就绪探针（环境 + 生产接线判定，不产出性能/准确率指标；指标见 tools/asr-eval/README.md）。
# 运行（WSL 内）：
#   bash tools/probe-asr-env.sh（在仓库根目录或任意位置均可）
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
PY=.venv-asr/bin/python
E=tools/asr-eval
pass=0; fail=0

ok()  { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf 'FAIL  %s\n        %s\n' "$1" "$2"; fail=$((fail + 1)); }

# A-01 venv 独立于线上解析 venv
if [ -x "$PY" ] && [ "$(cd .venv-asr && pwd -P)" != "$(cd .venv-parser && pwd -P 2>/dev/null || echo x)" ]; then
  ok "A-01 .venv-asr 存在且与 .venv-parser 隔离（$($PY -V 2>&1)）"
else
  bad "A-01 .venv-asr 缺失或未隔离" "跑 tools/asr-eval/setup-env.sh"
fi

# A-02 候选引擎 import + 版本锁定文件
ver=$($PY - <<'PY' 2>&1 || true
import importlib
print(" ".join(f"{m}{getattr(importlib.import_module(m), '__version__', '?')}" for m in ("faster_whisper","ctranslate2","sherpa_onnx","soundfile","av")))
PY
)
if printf '%s' "$ver" | grep -q 'ctranslate2'; then
  ok "A-02 引擎可导入：$ver"
else
  bad "A-02 引擎导入失败" "$ver"
fi
[ -s "$E/requirements.lock.txt" ] && ok "A-03 requirements.lock.txt 已落盘（$(wc -l < "$E/requirements.lock.txt") 行)" || bad "A-03 缺 requirements.lock.txt" "复现无依据"

# A-04 权重齐备：whisper tiny/base/small 四件套 + paraformer 四件套
missing=""
for size in tiny base small; do
  for f in model.bin config.json tokenizer.json vocabulary.txt; do
    [ -s "$E/models/whisper/$size/$f" ] || missing="$missing whisper/$size/$f"
  done
done
for f in model.int8.onnx tokens.txt am.mvn config.yaml; do
  [ -s "$E/models/paraformer-zh/$f" ] || missing="$missing paraformer-zh/$f"
done
if [ -z "$missing" ]; then
  ok "A-04 权重齐备：whisper tiny/base/small + paraformer int8（$(du -sh "$E/models" | cut -f1)）"
else
  bad "A-04 权重缺失：$missing" "跑 tools/asr-eval/download-models.sh"
fi

# A-05 样本集：wav 非空且时长可读
n=$($PY - <<'PY' 2>&1 || true
import glob, soundfile as sf
print(sum(1 for p in glob.glob("tools/asr-eval/samples/*.wav") if sf.info(p).frames > 1600))
PY
)
[ "${n:-0}" -ge 8 ] && ok "A-05 样本集就绪：$n 条真人中文语音（>0.1 s）" || bad "A-05 样本不足" "读到 $n 条，期望 ≥8"

# A-06/A-07 通路冒烟：两个引擎各转一条，只看「有没有出字」，不报耗时与准确率
smoke() {  # smoke <探针编号> <引擎> <结果后缀> <额外参数...>
  local id="$1" engine="$2" tag="$3"; shift 3
  local line chars
  line=$($PY "$E/run-asr.py" --engine "$engine" --audio "$E/samples/S_hf_0.wav" --tag "$tag" "$@" 2>&1 | tail -1) || { bad "$id $engine 冒烟未跑通" "$line"; return; }
  chars=$(python3 - "$E/results/asr-$tag.json" <<'PY' 2>/dev/null || true
import json,sys
d=json.load(open(sys.argv[1],encoding="utf-8"))
r=d["reports"][0]
print(r["chars"] if not r["error"] else f'ERR {r["error"]}')
PY
)
  if printf '%s' "$chars" | grep -qE '^[1-9][0-9]*$'; then
    ok "$id $engine 通路正常（出字 $chars 个；耗时与准确率不属本探针口径）"
  else
    bad "$id $engine 未出字" "$chars"
  fi
}
smoke A-06 paraformer smoke-para
smoke A-07 whisper smoke-wsp --size tiny --device cpu

# A-08 GPU 腿可跑性上报（显存是否够要等检测时看，这里只确认后端能枚举设备）
cap=$($PY - <<'PY' 2>&1 || true
import ctranslate2 as c2
try:
    n = c2.get_cuda_device_count()
    print(f"{n} {sorted(c2.get_supported_compute_types('cuda', 0))}")
except Exception as ex:
    print(f"0 {type(ex).__name__}")
PY
)
printf 'INFO  A-08 CT2 CUDA 后端：%s\n' "$cap"
printf '%s' "$cap" | grep -q '^0 ' && bad "A-08 GPU 腿不可枚举" "$cap" || ok "A-08 GPU 腿可枚举（显存余量属检测项，本探针不判定）"

# A-09 生产接线：解析器有 --asr 分支，且 Node 侧开关/解释器已接；Python 侧必须用 .venv-asr
if grep -q -- '--asr-max-seconds' tools/parser/parse.py && grep -q 'KH_ASR_PY' apps/api/src/parser/parser.service.ts; then
  ok "A-09 生产接线已命中（parse.py --asr + ParserService/KH_ASR_PY）"
else
  bad "A-09 生产接线缺失" "parse.py 或 ParserService 未接 --asr"
fi

# A-10 现网 API 未受影响
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:4000/health || true)
[ "$code" = "200" ] && ok "A-10 现网 API 仍在跑（/health 200）" || bad "A-10 现网 API 异常" "HTTP $code"

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
