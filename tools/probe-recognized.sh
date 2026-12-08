#!/usr/bin/env bash
# 识别摘要面板验收：造一份纯图 PDF，复用线上图片/语音/文本层 PDF 样本，
# 由 Windows 无头 Edge 读页面 DOM；结束清理自建空间与夹具。
# 前置：线上 API(4000) 与 web(5173) 可用，KH_OCR=1。
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
API="${API:-http://127.0.0.1:4000}"
WEB="${WEB:-http://127.0.0.1:5173}"
# 无头 Edge 在 Windows 侧：127.0.0.1 到不了 WSL，需用 WSL eth0 地址。
API_UI="${API_UI:-http://$(hostname -I | awk '{print $1}'):4000}"
NODE="/mnt/c/Program Files/nodejs/node.exe"
RUN="$(date +%s)$$"
AJ=/tmp/kh_recog_aj_$RUN.txt
FIX=/tmp/kh_recog_fix_$RUN
OUT="$ROOT/var/recognized"
mkdir -p "$OUT"
SID=""
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

cleanup(){
  if [ -n "$SID" ]; then
    psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
    psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  fi
  rm -rf "$FIX" "$AJ"
}
trap cleanup EXIT

curl -s -c "$AJ" -o /dev/null -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"admin@kh.local","password":"change_me_admin"}'
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
chk "login" "yes" "$([ -n "$AC" ] && echo yes)"

SID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST "$API/spaces" \
  -d "{\"name\":\"PR-RECOG $RUN\"}" | jget id)
chk "space-created" "yes" "$([ -n "$SID" ] && echo yes)"

mkdir -p "$FIX"
.venv-ocr/bin/python - "$FIX/scan.pdf" <<'PY'
import sys
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
img = Image.new("RGB", (1400, 600), "white")
d = ImageDraw.Draw(img)
try:
    f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 64)
except Exception:
    f = ImageFont.load_default()
d.text((80, 160), "SCAN FIXTURE 7731", fill="black", font=f)
d.text((80, 300), "RECOGNITION PANEL CHECK", fill="black", font=f)
img.save("/tmp/kh_recog_fix_img.png")
c = canvas.Canvas(sys.argv[1], pagesize=A4)
c.drawImage("/tmp/kh_recog_fix_img.png", 60, 400, width=500, height=214)
c.showPage()
c.save()
PY

PG=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -F "file=@$FIX/scan.pdf" -F "spaceId=$SID" -X POST "$API/uploads" | jget pageId)
chk "fixture-uploaded" "yes" "$([ -n "$PG" ] && echo yes)"

ST=""
for i in $(seq 1 90); do
  ST=$(psql "SELECT status FROM ingestion_jobs WHERE page_id='$PG' ORDER BY created_at DESC LIMIT 1")
  [ "$ST" = "ready" ] && break
  [ "$ST" = "failed" ] && break
  sleep 2
done
chk "fixture-ready" "ready" "$ST"
echo "fixture meta: $(psql "SELECT content->'parse'->'meta' FROM pages WHERE id='$PG'")"

IMG=$(psql "SELECT id FROM pages WHERE type='file' AND deleted_at IS NULL AND content->'parse'->'meta' ? 'ocr_chars' ORDER BY updated_at DESC LIMIT 1")
# 音频页判据必须用 ASR 独有的 asr_ms：'engine' 这个键 T0.5 之后 drawio 抽取也在写（值 mxgraph），
# 用 meta ? 'engine' 会把 .drawio 页当音频样本送去断言「转写摘要」——2026-11-28 收口跑就是这样挂的（R-1043）。
AUD=$(psql "SELECT id FROM pages WHERE type='file' AND deleted_at IS NULL AND content->'parse'->'meta' ? 'asr_ms' ORDER BY updated_at DESC LIMIT 1")
TXT=$(psql "SELECT id FROM pages WHERE type='file' AND deleted_at IS NULL AND content->'parse'->>'format'='pdf' AND coalesce((content->'parse'->'meta'->>'ocr_pages_done')::int,0)=0 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1")
chk "samples-found" "yes" "$([ -n "$IMG" ] && [ -n "$AUD" ] && [ -n "$TXT" ] && echo yes)"
echo "ids image=$IMG audio=$AUD ocrPdf=$PG textPdf=$TXT"

if "$NODE" tools/probe-recognized.mjs "$WEB" "$API_UI" "$IMG" "$AUD" "$PG" "$TXT" >"$OUT/probe.json" 2>"$OUT/probe.err"; then
  chk "ui-probe" "pass" "pass"
else
  chk "ui-probe" "pass" "fail"
  tail -6 "$OUT/probe.err" | sed 's/^/  /'
fi
grep -q '"pass": true' "$OUT/probe.json" || { echo "  probe.json:"; sed -n '1,40p' "$OUT/probe.json" | sed 's/^/  /'; }
echo "RESULT pass=$pass fail=$fail artifacts=$OUT"
bash "$(dirname "$0")/purge-probe-spaces.sh" >/dev/null 2>&1 || true
exit $fail