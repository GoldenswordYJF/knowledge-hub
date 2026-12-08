#!/usr/bin/env bash
# 人工识别（图片/PDF 查看页「识别文字」）端到端探针。
# 前置：WSL 内 API+Worker 已启动且 KH_OCR=1（.venv-ocr 可用）；用 admin 账号。
# 覆盖：入参与格式闸门 → 标记绕过 parsed 闸门（这是本功能的全部意义）→ 识别结果可检索
#       → 重复点击幂等 → 空结果落 OCR_EMPTY → 标记不被普通重建继承。
# 夹具自己画、自己传、自己删，不动既有语料；抹空正文只作用在本探针刚建的页上。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-manual-ocr.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1
REPO=$(cd .. && pwd)
PY="$REPO/.venv-ocr/bin/python"
[ -x "$PY" ] || { echo "缺少 $PY（人工识别与摄取识别共用这套环境）"; exit 1; }
TMP=$(mktemp -d)
CREATED=""
purge() { # 无论走到哪一步退出，都不把夹具留在语料里
  local p
  for p in $CREATED; do
    curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$p" >/dev/null
  done
  rm -rf "$TMP"
}
trap purge EXIT
KEY=MANOCRZ7731 # 只画进像素、不出现在标题里的关键词
KEY2=MANPDFZ7732 # PDF 腿用第二个词，避免两条腿的检索断言互相命中
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }

sql() {
  docker exec -i kh-pg psql -U kh -d kh -E -A -F'|' -v ON_ERROR_STOP=1 <<SQL
$1
SQL
}
post() { # path json → "http_code<TAB>body"
  printf '%s' "$(curl -s -m 60 -w $'\n%{http_code}' -b "$KH_JAR" -H 'content-type: application/json' \
    -H "x-csrf-token: $KH_CSRF" -d "$2" "$KH_BASE$1" | python3 -c 'import sys;s=sys.stdin.read();b,c=s.rsplit("\n",1);print(c+"\t"+b)')"
}
field() { printf '%s' "$2" | python3 -c "import json,sys;print(json.load(sys.stdin).get('$1',''))" 2>/dev/null; }
# 普通重建的响应里没有 jobId（只有人工识别那条腿返回），所以按页取最新一行任务来等。
page_job() { sql "SELECT id FROM ingestion_jobs WHERE page_id='$1'::uuid ORDER BY created_at DESC, id DESC LIMIT 1" | sed -n '2p'; }
wait_job() { # jobId [轮数] → "status<TAB>error_code<TAB>error_message"
  local id=$1 n=${2:-40} i j st ec em
  for i in $(seq 1 "$n"); do
    sleep 3
    j=$(curl -s -b "$KH_JAR" "$KH_BASE/jobs/$id")
    st=$(printf '%s' "$j" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["status"],d.get("errorCode") or "",(d.get("errorMessage") or "").replace("\t"," "),sep="\t")' 2>/dev/null)
    case "$st" in
      ready* | failed* | cancelled*) printf '%s' "$st"; return 0 ;;
    esac
  done
  printf 'timeout\t\t'; return 1
}

# 0) 夹具：文字只存在于像素里（标题用文件名，不含 KEY）
"$PY" - "$TMP" "$KEY" <<'PY' || { echo "夹具生成失败"; exit 1; }
import sys
from PIL import Image, ImageDraw, ImageFont
tmp, key = sys.argv[1], sys.argv[2]
img = Image.new("RGB", (1500, 420), "white")
d = ImageDraw.Draw(img)
f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 92)
d.text((60, 70), key, font=f, fill="black")
d.text((60, 230), "MANUAL OCR PROBE ONLY IN PIXELS", font=f, fill="black")
img.save(tmp + "/key.png")
Image.new("RGB", (900, 300), "white").save(tmp + "/blank.png")
PY
ok "M-00 夹具就绪（$KEY 仅存在于像素）"

SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }

upload() { # file → pageId
  local out code body
  out=$(curl -s -m 180 -w $'\n%{http_code}' -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
    -F "file=@$1" -F "spaceId=$SPACE" "$KH_BASE/uploads")
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  [ "$code" = "201" ] || { echo "上传失败 HTTP $code ${body:0:160}" >&2; return 1; }
  printf '%s' "$body" | python3 -c 'import json,sys;print(json.load(sys.stdin)["pageId"])'
}

PAGE=$(upload "$TMP/key.png") || exit 1
BLANK=$(upload "$TMP/blank.png") || exit 1
CREATED="$PAGE $BLANK"

# 摄取腿基线：KH_OCR=1 时图片入库即已识别（本次改动不得影响这条默认路径）
got=""
for _ in $(seq 1 40); do
  sleep 4
  curl -s -b "$KH_JAR" "$KH_BASE/pages/$PAGE" | grep -q "$KEY" && { got=yes; break; }
done
if [ -n "$got" ]; then ok "M-01 摄取自动识别未受影响（入库后正文含 $KEY）"; else no "M-01 摄取自动识别未受影响" "160 秒内正文无 $KEY"; fi

# 1) 闸门：人工识别只允许单页
r=$(post /admin/index/rebuild "{\"scope\":\"space\",\"spaceId\":\"$SPACE\",\"forceOcr\":\"ocr\"}")
if [ "${r%%$'\t'*}" = "400" ] && printf '%s' "$r" | grep -q "单页"; then
  ok "M-02 scope≠page 拒绝（400 仅支持单页）"
else
  no "M-02 scope≠page 拒绝" "${r:0:200}"
fi

# 2) 闸门：无原文件的笔记页
NOTE=$(sql "SELECT id FROM pages WHERE type='note' AND deleted_at IS NULL LIMIT 1" | sed -n '2p')
if [ -n "$NOTE" ]; then
  r=$(post "/admin/pages/$NOTE/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
  if [ "${r%%$'\t'*}" = "400" ] && printf '%s' "$r" | grep -q "没有可识别的原文件"; then
    ok "M-03 笔记页拒绝（400 没有可识别的原文件）"
  else
    no "M-03 笔记页拒绝" "${r:0:200}"
  fi
else
  no "M-03 笔记页拒绝" "语料里没有 note 页，用例未执行"
fi

# 3) 闸门：非图片/PDF 格式（docx 有文字层，人工识别不该去碰）
DOCX=$(sql "SELECT id FROM pages WHERE deleted_at IS NULL AND content->>'mime' LIKE '%wordprocessingml%' LIMIT 1" | sed -n '2p')
if [ -n "$DOCX" ]; then
  r=$(post "/admin/pages/$DOCX/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
  if [ "${r%%$'\t'*}" = "400" ] && printf '%s' "$r" | grep -q "仅支持图片/PDF"; then
    ok "M-04 非图片/PDF 格式拒绝（400 仅支持图片/PDF）"
  else
    no "M-04 非图片/PDF 格式拒绝" "${r:0:200}"
  fi
else
  no "M-04 非图片/PDF 格式拒绝" "语料里没有 docx 页，用例未执行"
fi

# 4) 核心：抹成"OCR 上线前入库"的样子（parsed=true 且正文为空、无向量），再比两条腿
sql "UPDATE pages SET content = jsonb_set(jsonb_set(content, '{pages}', '[{\"pageNo\":1,\"text\":\"\"}]'::jsonb), '{parsed}', 'true') WHERE id='$PAGE'::uuid;
     DELETE FROM chunks WHERE page_id='$PAGE'::uuid;" >/dev/null || { echo "夹具状态改写失败"; exit 1; }
rev0=$(sql "SELECT revision FROM pages WHERE id='$PAGE'::uuid" | sed -n '2p')

r=$(post "/admin/pages/$PAGE/rebuild-index" '{"scope":"page"}')
jid=$(page_job "$PAGE")
st=$(wait_job "$jid")
if [ "${r%%$'\t'*}" = "201" ] && printf '%s' "$st" | grep -q "^ready"; then
  if curl -s -b "$KH_JAR" "$KH_BASE/pages/$PAGE" | grep -q "$KEY"; then
    no "M-05 普通重建不重跑识别（parsed 闸门仍在）" "普通重建把正文补回来了，闸门已被绕过"
  else
    ok "M-05 普通重建不重跑识别（parsed 闸门仍在，正文仍空）"
  fi
else
  no "M-05 普通重建不重跑识别" "HTTP ${r%%$'\t'*} job=${st:0:80}"
fi

r=$(post "/admin/pages/$PAGE/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
jid=$(field jobId "${r#*$'\t'}")
st=$(wait_job "$jid" 60)
if [ "${r%%$'\t'*}" = "201" ] && printf '%s' "$st" | grep -q "^ready"; then
  ok "M-06 人工识别起 OCR（job ${jid:0:8} → ready）"
else
  no "M-06 人工识别起 OCR" "HTTP ${r%%$'\t'*} job=${st:0:120}"
fi
if curl -s -b "$KH_JAR" "$KH_BASE/pages/$PAGE" | grep -q "$KEY"; then
  ok "M-07 人工识别写回正文（标记绕过 parsed 闸门）"
else
  no "M-07 人工识别写回正文" "正文仍无 $KEY"
fi

# 5) 识别正文可检索（向量化确实做了，不只是写了 JSON）
hits=""
for _ in $(seq 1 6); do
  sleep 5
  curl -s -b "$KH_JAR" -G --data-urlencode "q=$KEY" --data-urlencode "limit=20" "$KH_BASE/search" | grep -q "$PAGE" && { hits=yes; break; }
done
if [ -n "$hits" ]; then ok "M-08 识别正文可检索（q=$KEY 命中本页）"; else no "M-08 识别正文可检索" "30 秒内 q=$KEY 未见 page=$PAGE"; fi

# 6) 幂等：正文没变化也要走完整索引，只把结论补在任务上，且不动 revision
revB=$(sql "SELECT revision FROM pages WHERE id='$PAGE'::uuid" | sed -n '2p')
r=$(post "/admin/pages/$PAGE/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
jid2=$(field jobId "${r#*$'\t'}")
st=$(wait_job "$jid2" 60)
rev1=$(sql "SELECT revision FROM pages WHERE id='$PAGE'::uuid" | sed -n '2p')
if printf '%s' "$st" | grep -q "^ready" && printf '%s' "$st" | grep -q "没有变化"; then
  ok "M-09 重复识别幂等（ready + 结论「识别后正文没有变化」）"
else
  no "M-09 重复识别幂等" "${st:0:160}"
fi
if [ -n "$revB" ] && [ "$revB" = "$rev1" ]; then
  ok "M-10 幂等跑完不改 revision（$revB → $rev1）"
else
  no "M-10 幂等跑完不改 revision" "revision $revB → $rev1"
fi

# 7) 标记不被普通重建继承：ready 之后再普通重建，活跃行不该带着 OCR 标记去起子进程
r=$(post "/admin/pages/$PAGE/rebuild-index" '{"scope":"page"}')
wait_job "$(page_job "$PAGE")" 60 >/dev/null
marker=$(sql "SELECT coalesce(parser,'NULL') FROM ingestion_jobs WHERE page_id='$PAGE'::uuid ORDER BY created_at DESC, id DESC LIMIT 1" | sed -n '2p')
if [ "$marker" = "NULL" ]; then
  ok "M-11 普通重建不继承人工识别标记（parser=NULL）"
else
  no "M-11 普通重建不继承人工识别标记" "parser=$marker"
fi

# 8) 空结果：完全没有正文可索引 → failed + OCR_EMPTY，而不是假装 ready
sql "UPDATE pages SET content = jsonb_set(content, '{parsed}', 'false') WHERE id='$BLANK'::uuid;" >/dev/null
r=$(post "/admin/pages/$BLANK/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
st=$(wait_job "$(field jobId "${r#*$'\t'}")" 60)
if printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "OCR_EMPTY"; then
  ok "M-12 空白图人工识别落 failed/OCR_EMPTY"
else
  no "M-12 空白图人工识别落 failed/OCR_EMPTY" "${st:0:160}"
fi

# 9) PDF 腿：无文本层的单页扫描 PDF（PIL 直接把位图封成 PDF），人工识别同样要能补正文
"$PY" - "$TMP" "$KEY2" <<'PY' || { echo "PDF 夹具生成失败"; exit 1; }
import sys
from PIL import Image, ImageDraw, ImageFont
tmp, key = sys.argv[1], sys.argv[2]
img = Image.new("RGB", (1500, 420), "white")
d = ImageDraw.Draw(img)
f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 92)
d.text((60, 70), key, font=f, fill="black")
d.text((60, 230), "SCANNED PDF NO TEXT LAYER", font=f, fill="black")
img.save(tmp + "/scan.pdf", "PDF")
PY
PDFPAGE=$(upload "$TMP/scan.pdf") || exit 1
PDF_ST=$(wait_job "$(page_job "$PDFPAGE")" 60)
got=""
for _ in $(seq 1 40); do
  sleep 4
  curl -s -b "$KH_JAR" "$KH_BASE/pages/$PDFPAGE" | grep -q "$KEY2" && { got=yes; break; }
done
if [ -n "$got" ] && printf '%s' "$PDF_ST" | grep -q '^ready'; then
  ok "M-13 扫描 PDF 自动识别未受影响（入库后正文含 $KEY2）"
else
  no "M-13 扫描 PDF 自动识别未受影响" "160 秒内正文无 $KEY2；job=${PDF_ST:0:120}"
fi
sql "UPDATE pages SET content = jsonb_set(jsonb_set(content, '{pages}', '[{\"pageNo\":1,\"text\":\"\"}]'::jsonb), '{parsed}', 'true') WHERE id='$PDFPAGE'::uuid;
     DELETE FROM chunks WHERE page_id='$PDFPAGE'::uuid;" >/dev/null
r=$(post "/admin/pages/$PDFPAGE/rebuild-index" '{"scope":"page","forceOcr":"ocr"}')
st=$(wait_job "$(field jobId "${r#*$'\t'}")" 60)
if printf '%s' "$st" | grep -q "^ready" && curl -s -b "$KH_JAR" "$KH_BASE/pages/$PDFPAGE" | grep -q "$KEY2"; then
  ok "M-14 扫描 PDF 人工识别补回正文（无文本层→OCR）"
else
  no "M-15 扫描 PDF 人工识别补回正文" "HTTP ${r%%$'\t'*} job=${st:0:120}"
fi

# 10) 清理：删掉本次自建的页（软删，索引与任务留在历史里）
for p in "$PAGE" "$BLANK" "$PDFPAGE"; do
  curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$p"
done
ok "M-15 夹具页已清理（$PAGE / $BLANK / $PDFPAGE）"

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
