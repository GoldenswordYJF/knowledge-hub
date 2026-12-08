#!/usr/bin/env bash
# OCR 在线端到端探针：扫描件上传→Worker 识别→按识别正文检索命中；也用于对照"缺省关闭时行为不变"。
# 前置：API+Worker 已启动；MODE=on 时 Worker 需带 KH_OCR=1 与 .venv-ocr。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- env KH_OCR_EXPECT=on bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-ocr-live.sh
#   wsl.exe -d ubuntu-fpga -- env KH_OCR_EXPECT=off bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-ocr-live.sh
# 说明：断言按 pageId 精确匹配，不依赖语料里是否已有同名词。
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1
MODE="${KH_OCR_EXPECT:-on}"
IMG="${KH_OCR_IMG:-$PWD/ocr-eval/samples/D_scan_p1.png}"
KEY=HIKROBOT # 样本封面必带的品牌字样（离线判定 O-02 用同一关键词）
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }

SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }

# 1) 无描述的扫描件上传：开 OCR 应入库（201）；关 OCR 应回 400 索要 description（F-11 原语义）
out=$(curl -s -m 120 -w $'\n%{http_code}' -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
  -F "file=@${IMG};type=image/png" -F "spaceId=$SPACE" "$KH_BASE/uploads")
code=${out##*$'\n'}
body=${out%$'\n'*}
if [ "$MODE" = "off" ]; then
  if [ "$code" = "400" ] && printf '%s' "$body" | grep -q "description"; then
    ok "L-01 未开 OCR 时图片仍要求 description（HTTP 400）"
  else
    no "L-01 未开 OCR 时图片仍要求 description" "HTTP $code ${body:0:200}"
  fi
else
  if [ "$code" != "201" ]; then
    no "L-01 扫描件免描述上传入库" "HTTP $code ${body:0:200}"
    printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
    exit 1
  fi
  page=$(printf '%s' "$body" | python3 -c 'import json,sys;print(json.load(sys.stdin)["pageId"])')
  ok "L-01 扫描件免描述上传入库（page=$page）"

  # 2) Worker 识别完成后，识别正文进入检索：按关键词查，命中项里必须有这张图
  found=""
  for _ in $(seq 1 40); do
    sleep 5
    r=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=$KEY" --data-urlencode limit=20 "$KH_BASE/search")
    printf '%s' "$r" | grep -q "$page" && { found=yes; break; }
  done
  if [ -n "$found" ]; then
    ok "L-02 识别正文可检索（q=$KEY 命中本图）"
  else
    no "L-02 识别正文可检索" "200 秒内 q=$KEY 未见 page=$page"
  fi

  # 3) 页面产物：正文里有识别文本，且解析器与页数记账正确
  p=$(curl -s -b "$KH_JAR" "$KH_BASE/pages/$page")
  if printf '%s' "$p" | grep -q "$KEY" && printf '%s' "$p" | grep -q '"parsed":true'; then
    ok "L-03 页面正文含识别文本且 parsed=true"
  else
    no "L-03 页面正文含识别文本" "$(printf '%s' "$p" | cut -c1-200)"
  fi
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
