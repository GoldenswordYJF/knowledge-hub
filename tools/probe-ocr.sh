#!/usr/bin/env bash
# OCR 解析探针：验证 parse.py 的 --ocr 分支可用，且缺省路径（不开 OCR）与今天逐字节一致。
# 语料前提：tools/ocr-eval/samples（重建见其 README）+ 对象库 7efd…pdf（47 页，其中 3 页无文本层）。
# 运行（WSL 内，需 .venv-ocr 与 .venv-parser 两个解释器）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-ocr.sh
set -u
cd "$(dirname "$0")/.." || exit 1
PY_OCR="${KH_OCR_PY:-.venv-ocr/bin/python}"
PY_PARSE="${KH_PARSER_PY:-.venv-parser/bin/python}"
PARSE=tools/parser/parse.py
S=tools/ocr-eval/samples
O=var/tmp/probe-ocr
mkdir -p "$O"
# 清掉上次产物：parse.py 崩溃时不会写 json，旧文件会让断言假 PASS。
rm -f "$O"/*.json "$O"/*.log
PDF=apps/api/var/objects/source/7e/fd/7efdf2e9c64ce04eb793a07e83efe7ea6513857da2d526fcec137166763b1d1f.pdf
DOCX=apps/api/var/objects/source/97/2f/972faadcdb063d233bc53b72f5065c7e265c85822d6cfb3d1dc6ff933bf44443.docx
PPTX=apps/api/var/objects/source/3f/6a/3f6aa8e61fff4aa892efb8fab30f7da02cad0de3cf24ef275324af9eedf94aa0.pptx

pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$(tr '\n' ' ' <"$2" 2>/dev/null | cut -c1-200)"; fail=$((fail + 1)); }

# run <日志名> <命令…>：stdout+stderr 落 var/tmp/probe-ocr/<日志名>.log
run() { local log="$O/$1.log"; shift; timeout 600 "$@" >"$log" 2>&1; }

# 1) 不开 OCR 时图片仍拒解析（F-11 描述检索语义不变）
run o1 "$PY_PARSE" "$PARSE" --input "$S/D_scan_p1.png" --output "$O/o1.json" --format png
if [ ! -f "$O/o1.json" ] && grep -q "kh-parse-error: UNSUPPORTED_FORMAT" "$O/o1.log"; then
  ok "O-01 图片不开 OCR 仍拒解析（终端错误、无产物）"
else
  no "O-01 图片不开 OCR 仍拒解析" "$O/o1.log"
fi

# 2) 扫描页图片开 OCR：出文且关键标识命中
run o2 "$PY_OCR" "$PARSE" --input "$S/D_scan_p1.png" --output "$O/o2.json" --format png --ocr
if [ -s "$O/o2.json" ] && grep -q "HIKROBOT" "$O/o2.json"; then
  ok "O-02 扫描页图片识别出文（含 HIKROBOT）"
else
  no "O-02 扫描页图片识别" "$O/o2.log"
fi

# 3) 无文字照片：活下来且零字（不幻觉、不被内存硬止打死）
run o3 "$PY_OCR" "$PARSE" --input "$S/A_photo.jpg" --output "$O/o3.json" --format jpg --ocr
if grep -q "chars=0 " "$O/o3.log"; then
  ok "O-03 无字照片零输出且不崩（$(cat "$O/o3.log")）"
else
  no "O-03 无字照片" "$O/o3.log"
fi

# 4) 扫描 PDF：只识别 3 张无文本层页，OCR 后不再报 OCR_NEEDED
run o4 "$PY_OCR" "$PARSE" --input "$PDF" --output "$O/o4.json" --format pdf --ocr
if grep -q "ocr_pages_done\": 3" "$O/o4.json" && grep -q "HIKROBOT" "$O/o4.json" &&
  ! grep -q "OCR_NEEDED" "$O/o4.json"; then
  ok "O-04 扫描 PDF 补识 3 页（done=3、含 HIKROBOT、不再 OCR_NEEDED）"
else
  no "O-04 扫描 PDF 补识" "$O/o4.log"
fi

# 5) 页数上限：--ocr-max-pages 2 → 记 1 页跳过并告警 OCR_LIMITED
run o5 "$PY_OCR" "$PARSE" --input "$PDF" --output "$O/o5.json" --format pdf --ocr --ocr-max-pages 2
if grep -q "ocr_pages_done\": 2" "$O/o5.json" && grep -q "ocr_pages_skipped\": 1" "$O/o5.json" &&
  grep -q "OCR_LIMITED" "$O/o5.json"; then
  ok "O-05 识别页数上限生效（done=2、skipped=1、OCR_LIMITED）"
else
  no "O-05 识别页数上限" "$O/o5.log"
fi

# 6) 回归：同一 PDF 不开 OCR 的产物与开 OCR 的产物，在有文本层的页上逐字一致
run o6 "$PY_PARSE" "$PARSE" --input "$PDF" --output "$O/o6.json" --format pdf
if [ -s "$O/o6.json" ] && [ -s "$O/o4.json" ] && SAME=$("$PY_OCR" tools/ocr-eval/cmp-pages.py "$O/o6.json" "$O/o4.json"); then
  ok "O-06 文本层页未受 OCR 影响（$SAME）"
else
  no "O-06 文本层页回归" "$O/o6.log"
fi

# 7) 回归：docx/pptx 走原解释器，产物照旧
run o7a "$PY_PARSE" "$PARSE" --input "$DOCX" --output "$O/o7a.json" --format docx
run o7b "$PY_PARSE" "$PARSE" --input "$PPTX" --output "$O/o7b.json" --format pptx
if grep -q "kh-parse-ok docx units=1 chars=[1-9]" "$O/o7a.log" && grep -q "kh-parse-ok pptx units=[1-9]" "$O/o7b.log"; then
  ok "O-07 docx/pptx 解析未回归"
else
  no "O-07 docx/pptx 解析未回归" "$O/o7a.log"
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
