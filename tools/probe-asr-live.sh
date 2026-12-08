#!/usr/bin/env bash
# ASR 在线端到端探针：音频免描述上传→Worker 转写→转写正文可检索、kind=audio 过滤、音频预览；也用于对照"缺省关闭时行为不变"。
# 前置：API+Worker 已启动；MODE=on 时 Worker 需带 KH_ASR=1 与 .venv-asr（tools/start-api.sh 默认如此）。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- env KH_ASR_EXPECT=on bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-asr-live.sh
#   wsl.exe -d ubuntu-fpga -- env KH_ASR_EXPECT=off bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-asr-live.sh
# 说明：断言按 pageId 精确匹配；关键词取 T1 录音里必说的"物理电路板"（与离线 S-02 同词）。
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1
MODE="${KH_ASR_EXPECT:-on}"
AUDIO="${KH_ASR_AUDIO:-$PWD/asr-eval/samples/T1_rgmii.wav}"
KEY=物理电路板
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)" 2>/dev/null; }

[ -f "$AUDIO" ] || { echo "缺音频样本 $AUDIO"; exit 1; }
SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | jget 'd[0]["id"]')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }

out=$(curl -s -m 180 -w $'\n%{http_code}' -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
  -F "file=@${AUDIO};type=audio/wav" -F "spaceId=$SPACE" "$KH_BASE/uploads")
code=${out##*$'\n'}
body=${out%$'\n'*}

if [ "$MODE" = "off" ]; then
  if [ "$code" = "400" ] && printf '%s' "$body" | grep -q "description"; then
    ok "L-01 未开 ASR 时音频仍要求 description（HTTP 400）"
  else
    no "L-01 未开 ASR 时音频仍要求 description" "HTTP $code ${body:0:200}"
  fi
  printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
  [ "$fail" -eq 0 ]
  exit
fi

if [ "$code" != "201" ]; then
  no "L-01 音频免描述上传入库" "HTTP $code ${body:0:200}"
  printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
  exit 1
fi
page=$(printf '%s' "$body" | jget 'd["pageId"]')
ok "L-01 音频免描述上传入库（page=$page）"

# 2) 转写完成后正文进入检索
found=""
for _ in $(seq 1 48); do
  sleep 5
  r=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=$KEY" --data-urlencode limit=20 "$KH_BASE/search")
  printf '%s' "$r" | grep -q "$page" && { found=yes; break; }
done
if [ -n "$found" ]; then
  ok "L-02 转写正文可检索（q=$KEY 命中本页）"
else
  no "L-02 转写正文可检索" "240 秒内 q=$KEY 未见 page=$page"
fi

# 3) 页面产物：parsed=true、引擎记账、段落带时间戳、源对象是音频
p=$(curl -s -b "$KH_JAR" "$KH_BASE/pages/$page")
checks=$(printf '%s' "$p" | python3 -c '
import json,sys
d=json.load(sys.stdin); c=d.get("content") or {}; meta=(c.get("parse") or {}).get("meta") or {}
pages=c.get("pages") or []
print(
  "parsed" if c.get("parsed") else "",
  "engine" if meta.get("engine")=="paraformer-zh-int8" else "",
  "stamp" if pages and pages[0].get("text","").startswith("[") else "",
  "mime" if str(c.get("mime","")).startswith("audio/") else "",
)' 2>/dev/null)
if printf '%s' "$checks" | grep -q "parsed" && printf '%s' "$checks" | grep -q "engine" \
   && printf '%s' "$checks" | grep -q "stamp" && printf '%s' "$checks" | grep -q "mime"; then
  ok "L-03 页面 parsed=true、engine=paraformer-zh-int8、段落带时间戳、mime=audio/*"
else
  no "L-03 页面产物" "$(printf '%s' "$p" | cut -c1-300)"
fi

# 4) kind=audio 过滤命中、非音频类别不命中（PAGE_KINDS 新增项生效）
hit=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=$KEY" --data-urlencode "kind=audio" --data-urlencode limit=20 "$KH_BASE/search")
miss=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=$KEY" --data-urlencode "kind=image" --data-urlencode limit=20 "$KH_BASE/search")
if printf '%s' "$hit" | grep -q "$page" && ! printf '%s' "$miss" | grep -q "$page"; then
  ok "L-04 kind=audio 命中本页、kind=image 不命中"
else
  no "L-04 kind 过滤" "audio命中=$(printf '%s' "$hit" | grep -c "$page") image命中=$(printf '%s' "$miss" | grep -c "$page")"
fi

# 5) 音频预览：免转换直出，Content-Type 为 audio/*
oid=$(printf '%s' "$p" | jget 'next((o["id"] for o in d.get("objects") or [] if o.get("role")=="source"), "")')
if [ -z "$oid" ]; then
  oid=$(printf '%s' "$p" | jget '(d.get("objects") or [{}])[0].get("id","")')
fi
ph=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' -b "$KH_JAR" -H "Range: bytes=0-1023" "$KH_BASE/pages/$page/objects/$oid/preview")
case "$ph" in
  200\ audio/*|206\ audio/*) ok "L-05 音频预览可播（$ph）" ;;
  *) no "L-05 音频预览" "$ph" ;;
esac

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
