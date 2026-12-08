#!/usr/bin/env bash
# pptx 预览现网探针：跑真页面 × 真路由，并把「转换预览体积闸门」用一次性低上限实例验实。
# 跑法：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-pptx-preview.sh
# 只读现网数据（不建页、不改设置）；唯一自起的进程是 :4013 的第二台 API（KH_CONVERT_MAX_MB=1），按 pid 文件收掉。
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf 'PASS %s %s\n' "$1" "$2"; }
no() { FAIL=$((FAIL + 1)); printf 'FAIL %s %s → %s\n' "$1" "$2" "$3"; }
info() { printf '     %s\n' "$1"; }

sql() { docker exec -i kh-pg psql -U kh -d kh -q -tA -F' ' -f - 2>&1 | tr -d '\r'; }
# objects 表没有 filename（文件名在 pages.content->>'filename'），体积列叫 size。
find_obj() { # find_obj <mime-ish like pattern> → "pageId objectId size"
  printf "select p.id, po.object_id, o.size from pages p join page_objects po on po.page_id=p.id join objects o on o.id=po.object_id where p.deleted_at is null and po.role='source' and o.mime like '%s' order by o.size desc limit 1;\n" "$1" | sql
}

PPT=$(find_obj 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
DOC=$(find_obj 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
PDF=$(find_obj 'application/pdf')
CSV=$(find_obj 'text/csv')
PID=${PPT%% *}; OID=$(echo "$PPT" | awk '{print $2}'); OSIZE=$(echo "$PPT" | awk '{print $3}')
DPID=${DOC%% *}; DOID=$(echo "$DOC" | awk '{print $2}')
FPID=${PDF%% *}; FOID=$(echo "$PDF" | awk '{print $2}')
CPID=${CSV%% *}; COID=$(echo "$CSV" | awk '{print $2}')

if [ -n "$PPT" ]; then
  ok X-01 "现网有活着的 pptx 源对象（页 ${PID:0:8} 对象 ${OID:0:8}，$((OSIZE / 1024)) KB）"
else
  no X-01 "找到未删除页面的 pptx 源对象" "库里没有，后续检查无从执行"
fi
probe_login || exit 1

get() { # get <pageId> <objectId> <route> → 首行 "code 字节数"，正文留在 /tmp/kh-pptx-body
  curl -s -o /tmp/kh-pptx-body -w '%{http_code} %{size_download}' -m 180 -b "$KH_JAR" "$KH_BASE/pages/$1/objects/$2/$3"
}

if [ -n "$PPT" ]; then
  R=$(get "$PID" "$OID" pptx)
  CODE=${R%% *}; BYTES=${R##* }
  # 响应是 JSON（{html, filename, messages}），页卡数要先取 html 字段再数，直接 grep 整包会数不到引号。
  python3 - <<'PY' > /tmp/kh-pptx-html.txt
import json
print(json.load(open('/tmp/kh-pptx-body')).get('html', ''))
PY
  N=$(grep -o 'class="pptx-slide"' /tmp/kh-pptx-html.txt | wc -l | tr -d ' ')
  IMG=$(grep -o 'data:image/' /tmp/kh-pptx-html.txt | wc -l | tr -d ' ')
  T0=$(date +%s%3N)
  get "$PID" "$OID" pptx > /dev/null
  T1=$(date +%s%3N)
  if [ "$CODE" = "200" ] && [ "$N" -ge 1 ] && [ "$N" -le 400 ]; then
    ok X-02 "GET /pptx → 200，$N 张页卡、$IMG 处内联图（冷启动那次后，重复请求 $((T1 - T0)) ms）"
  else
    no X-02 "GET /pptx" "code=$CODE 页卡=$N"
  fi
  if [ "$BYTES" -gt 0 ] && [ "$BYTES" -lt 9500000 ]; then
    ok X-03 "响应 $((BYTES / 1024)) KB，低于 9 MB 内联预算红线"
  else
    no X-03 "响应体积有界" "$BYTES 字节"
  fi
  if grep -qiE '<script|<iframe|onclick=|onerror=|javascript:' /tmp/kh-pptx-html.txt; then
    no X-04 "产物不含可执行标签/事件属性" "命中危险片段"
  else
    ok X-04 "产物不含可执行标签/事件属性（script/iframe/on*=javascript: 均无）"
  fi
  if grep -q '"messages":\[' /tmp/kh-pptx-body; then
    MSG=$(python3 -c 'import json;print(" / ".join(json.load(open("/tmp/kh-pptx-body")).get("messages",[])))' 2>/dev/null)
    info "降级提示: ${MSG:0:220}"
  fi
  D=$(get "$PID" "$OID" download)
  [ "${D%% *}" = "200" ] && ok X-05 "同对象 /download 仍 200（新路由没动下载路径）" || no X-05 "同对象 /download" "code=${D%% *}"
else
  info "X-02…X-05 跳过（无 pptx 对象）"
fi

if [ -n "$DOC" ]; then
  Q=$(get "$DPID" "$DOID" docx)
  [ "${Q%% *}" = "200" ] && ok X-06 "docx 预览回归 → 200（${Q##* } 字节，旧路径未破坏）" || no X-06 "docx 预览回归" "code=${Q%% *}"
  Q=$(get "$DPID" "$DOID" pptx)
  [ "${Q%% *}" = "415" ] && ok X-07 "docx 对象走 /pptx → 415（类型闸门）" || no X-07 "docx 对象走 /pptx" "code=${Q%% *}"
else
  info "X-06/X-07 跳过（无 docx 对象）"
fi

NEG="${FPID:-${CPID:-}}"
NEGOID="${FOID:-${COID:-}}"
if [ -n "$NEG" ]; then
  Q=$(get "$NEG" "$NEGOID" pptx)
  [ "${Q%% *}" = "415" ] && ok X-08 "非 pptx（$([ -n "$FPID" ] && echo pdf || echo csv)）走 /pptx → 415" || no X-08 "非 pptx 走 /pptx" "code=${Q%% *}"
else
  info "X-08 跳过（无可用的 pdf/csv 对象）"
fi

if [ -n "$CPID" ]; then
  Q=$(get "$CPID" "$COID" csv)
  [ "${Q%% *}" = "200" ] && ok X-09 "csv 预览回归 → 200（${Q##* } 字节）" || no X-09 "csv 预览回归" "code=${Q%% *}"
else
  info "X-09 跳过（无 csv 对象）"
fi

# 体积闸门：现网 64 MB 上限碰不到任何真文件，用 KH_CONVERT_MAX_MB=1 的第二台实例把 7.8 MB 的 pptx 顶在门外。
GATE_LOG=/tmp/kh-pptx-gate-api.log
GATE_PID=/tmp/kh-pptx-gate.pid
if [ -n "$PPT" ]; then
  (
    cd ../apps/api || exit 1
    export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
    PORT=4013 KH_CONVERT_MAX_MB=1 setsid nohup node dist/main.js > $GATE_LOG 2>&1 < /dev/null &
    echo $! > $GATE_PID
  )
  c=""
  # /mnt/d 上的 node_modules 冷读：实测第二台实例从 exec 到 listening 要 2–3 分钟，40 s 窗口必然误报。
  for i in $(seq 1 60); do
    sleep 5
    c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4013/health || true)
    [ "$c" = "200" ] && { info "临时 API 就绪（$((i * 5))s）"; break; }
  done
  if [ "$c" = "200" ]; then
    KH_BASE=http://127.0.0.1:4013 probe_login >/dev/null 2>&1
    G=$(curl -s -D /tmp/kh-pptx-gate.hdr -o /tmp/kh-pptx-gate.body -w '%{http_code}' -m 60 -b "$KH_JAR" \
      "http://127.0.0.1:4013/pages/$PID/objects/$OID/pptx")
    REASON=$(python3 -c 'import json;print(json.load(open("/tmp/kh-pptx-gate.body")).get("error",{}).get("message") or json.load(open("/tmp/kh-pptx-gate.body")).get("message") or "")' 2>/dev/null)
    if [ "$G" = "413" ] && printf '%s' "$REASON" | grep -q "转换预览上限"; then
      ok X-10 "上限闸门：1 MB 档下 $((OSIZE / 1024)) KB 的 pptx → 413（未读字节即拒）"
      info "返回文案: ${REASON:0:120}"
    else
      no X-10 "上限闸门" "code=$G body=${REASON:0:120} 见 $GATE_LOG"
    fi
  else
    no X-10 "上限闸门" "临时 API 未就绪，见 $GATE_LOG"
  fi
  [ -f $GATE_PID ] && kill "$(cat $GATE_PID)" 2>/dev/null && info "临时 :4013 实例已收掉（pid=$(cat $GATE_PID)）"
  rm -f $GATE_PID /tmp/kh-pptx-gate.body /tmp/kh-pptx-gate.hdr
fi

printf '\nprobe-pptx-preview PASS=%s FAIL=%s\n' "$PASS" "$FAIL"
rm -f /tmp/kh-pptx-body
[ "$FAIL" = "0" ]
