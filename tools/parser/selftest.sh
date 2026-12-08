#!/usr/bin/env bash
# 解析器自检：只跑 Python 侧，不依赖 API/数据库。
# 用法：tools/parser/selftest.sh（需要 .venv-parser，见 requirements.txt）
set -uo pipefail
cd "$(dirname "$0")/../.."
PY=.venv-parser/bin/python
T=/tmp/kh-parse-selftest
rm -rf "$T"; mkdir -p "$T"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }

$PY tools/parser/make_fixtures.py "$T" > "$T/gen.txt" 2>&1
chk fixtures-generated 0 $?

run(){ # name input extra
  $PY tools/parser/parse.py --input "$2" --output "$T/$1.json" ${3:+--format $3} > "$T/$1.out" 2>&1
  echo $? > "$T/$1.code"
}

run pdf "$T/doc.pdf"
chk pdf-exit 0 "$(cat "$T/pdf.code")"
chk pdf-units 5 "$(sed -n 's/.*units=\([0-9]*\).*/\1/p' "$T/pdf.out")"
chk pdf-page3-token yes "$(grep -c "青橙试纸" "$T/pdf.json" | awk '{print ($1>0)?"yes":"no"}')"
chk pdf-page5-token yes "$(grep -c "紫贝钙片" "$T/pdf.json" | awk '{print ($1>0)?"yes":"no"}')"

run enc "$T/enc.pdf"
chk enc-terminal 3 "$(cat "$T/enc.code")"
chk enc-code PASSWORD_PROTECTED "$(sed -n 's/kh-parse-error: \([A-Z_]*\).*/\1/p' "$T/enc.out")"

run scan "$T/scan.pdf"
chk scan-exit 0 "$(cat "$T/scan.code")"
chk scan-warning OCR_NEEDED "$(grep -o OCR_NEEDED "$T/scan.json" | head -1)"

run docx "$T/note.docx"
chk docx-exit 0 "$(cat "$T/docx.code")"
chk docx-token yes "$(grep -c "弦乐校音" "$T/docx.json" | awk '{print ($1>0)?"yes":"no"}')"
chk docx-heading yes "$(grep -c '## 校音流程' "$T/docx.json" | awk '{print ($1>0)?"yes":"no"}')"
chk docx-table yes "$(grep -c 'E4' "$T/docx.json" | awk '{print ($1>0)?"yes":"no"}')"
chk docx-no-page-no yes "$(grep -c '"page_no"' "$T/docx.json" | awk '{print ($1==0)?"yes":"no"}')"

run pptx "$T/deck.pptx"
chk pptx-exit 0 "$(cat "$T/pptx.code")"
chk pptx-units 3 "$(sed -n 's/.*units=\([0-9]*\).*/\1/p' "$T/pptx.out")"
chk pptx-token yes "$(grep -c "陀螺平衡" "$T/pptx.json" | awk '{print ($1>0)?"yes":"no"}')"

cp "$T/doc.pdf" "$T/x.txt"
run astext "$T/x.txt" pdf
chk forced-format-exit 0 "$(cat "$T/astext.code")"
cp "$T/note.docx" "$T/unknown.xyz"
run unknown "$T/unknown.xyz"
chk unknown-terminal 3 "$(cat "$T/unknown.code")"
chk unknown-code UNSUPPORTED_FORMAT "$(sed -n 's/kh-parse-error: \([A-Z_]*\).*/\1/p' "$T/unknown.out")"

echo "RESULT pass=$pass fail=$fail out=$T"
