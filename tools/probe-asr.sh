#!/usr/bin/env bash
# ASR 解析探针（离线）：验证 parse.py --asr 的开关语义、VAD 出文与时间戳、m4a 解码、超长拒绝，
# 并确认不开 --asr 时音频仍按 UNSUPPORTED_FORMAT 拒绝（接入前行为不变）。
# 运行（WSL 内，需 .venv-asr 与 .venv-parser）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-asr.sh
set -u
cd "$(dirname "$0")/.." || exit 1
PY_ASR="${KH_ASR_PY:-.venv-asr/bin/python}"
PY_PARSE="${KH_PARSER_PY:-.venv-parser/bin/python}"
PARSE=tools/parser/parse.py
S=tools/asr-eval/samples
O=var/tmp/probe-asr
mkdir -p "$O"

pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$(tr '\n' ' ' <"$2" 2>/dev/null | cut -c1-200)"; fail=$((fail + 1)); }

run() { local log="$O/$1.log"; shift; timeout 600 "$@" >"$log" 2>&1; }

# 1) 不开 --asr：音频仍未接入解析器（接入前的 F-11 语义）
rm -f "$O/s1.json"
run s1 "$PY_ASR" "$PARSE" --input "$S/T1_rgmii.wav" --output "$O/s1.json" --format wav
if [ ! -f "$O/s1.json" ] && grep -q "kh-parse-error: UNSUPPORTED_FORMAT" "$O/s1.log"; then
  ok "S-01 不开 ASR 时音频拒解析（终端错误、无产物）"
else
  no "S-01 不开 ASR 时音频拒解析" "$O/s1.log"
fi

# 2) 开 --asr：VAD 分段出文，段首带时间偏移
run s2 "$PY_ASR" "$PARSE" --input "$S/T1_rgmii.wav" --output "$O/s2.json" --format wav --asr
if grep -q "kh-parse-ok wav" "$O/s2.log" && grep -q "物理电路板" "$O/s2.json"; then
  ok "S-02 T1 语音转写出文（含“物理电路板”）"
else
  no "S-02 T1 语音转写" "$O/s2.log"
fi

if grep -q '\[0:00' "$O/s2.json" && grep -q '"segments"' "$O/s2.json" && grep -q '"duration_s"' "$O/s2.json"; then
  ok "S-03 段落带时间戳且 meta 记 duration/segments（$(grep -o '"segments": [0-9]*' "$O/s2.json")）"
else
  no "S-03 时间戳/meta" "$O/s2.json"
fi

# 3) m4a（手机录音常见容器）：PyAV 解码路径
if [ ! -s "$O/t1.m4a" ]; then
  "$PY_ASR" - "$S/T1_rgmii.wav" "$O/t1.m4a" >"$O/m4a-encode.log" 2>&1 <<'PY'
import sys
import av

src, dst = sys.argv[1], sys.argv[2]
with av.open(src) as inp:
    stream = inp.streams.audio[0]
    out = av.open(dst, "w")
    enc = out.add_stream("aac", rate=16000, layout="mono")
    for frame in inp.decode(stream):
        for pkt in enc.encode(frame):
            out.mux(pkt)
    for pkt in enc.encode(None):
        out.mux(pkt)
    out.close()
PY
fi
run s3 "$PY_ASR" "$PARSE" --input "$O/t1.m4a" --output "$O/s3.json" --format m4a --asr
if grep -q "kh-parse-ok m4a" "$O/s3.log" && grep -q "物理电路板" "$O/s3.json"; then
  ok "S-04 m4a 可解码转写（AAC 容器）"
else
  no "S-04 m4a 解码" "$O/s3.log"
fi

# 4) 超长音频：终端拒绝而不是撑到 600 s 超时
rm -f "$O/s4.json"
run s4 "$PY_ASR" "$PARSE" --input "$S/T1_rgmii.wav" --output "$O/s4.json" --format wav --asr --asr-max-seconds 1
if [ ! -f "$O/s4.json" ] && grep -q "kh-parse-error: ASR_TOO_LONG" "$O/s4.log"; then
  ok "S-05 超长音频终端拒绝（ASR_TOO_LONG）"
else
  no "S-05 超长拒绝" "$O/s4.log"
fi

# 5) 默认路径回归：docx 抽取仍走 .venv-parser（ASR 改动不碰既有分支）
DOCX=apps/api/var/objects/source/97/2f/972faadcdb063d233bc53b72f5065c7e265c85822d6cfb3d1dc6ff933bf44443.docx
if [ -f "$DOCX" ]; then
  run s5 "$PY_PARSE" "$PARSE" --input "$DOCX" --output "$O/s5.json" --format docx
  if grep -q "kh-parse-ok docx" "$O/s5.log"; then
    ok "S-06 docx 默认抽取未回归"
  else
    no "S-06 docx 回归" "$O/s5.log"
  fi
else
  no "S-06 docx 回归" "缺样本 $DOCX"
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
