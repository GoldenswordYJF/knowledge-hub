#!/usr/bin/env bash
# 三期 T0.5 在线探针：drawio/mmd 免描述上传 → Worker 纯 Node 抽取 → 图内文字可检索。
# 断言的是"抽取链路真的落进正文和索引"，不是离线函数的返回值（离线部分见 probe-diagram-text.mjs）。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-diagram-live.sh
# 夹具在 /tmp 现生成（不入库不提交）；测完按 pageId 硬删，不留测试页。
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1

pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }
ids=()

SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }

DIR=$(mktemp -d)
python3 - "$DIR" <<'PY'
import base64, sys, urllib.parse, zlib

d = sys.argv[1]
cells = (
    '<mxCell id="0"/><mxCell id="1" parent="0"/>'
    '<mxCell id="2" value="分布式探针采集层" style="rounded=0;html=1;" vertex="1" parent="1"/>'
    '<mxCell id="3" value="探针解析层" style="rounded=0;html=1;" vertex="1" parent="1"/>'
    '<mxCell id="4" edge="1" source="2" target="3" value="探针连线甲" parent="1"/>'
)
model = '<mxGraphModel dx="1" dy="1"><root>%s</root></mxGraphModel>' % cells
open(d + "/plain.drawio", "w", encoding="utf-8").write(
    '<mxfile host="Electron"><diagram name="探针明文页" id="p1">%s</diagram></mxfile>' % model
)
z = zlib.compressobj(9, zlib.DEFLATED, -15)  # raw deflate = drawio 用的 deflateRaw
blob = z.compress(urllib.parse.quote(model).encode("latin1")) + z.flush()
open(d + "/packed.drawio", "w", encoding="utf-8").write(
    '<mxfile host="app"><diagram name="探针压缩页" id="q1">%s</diagram></mxfile>' % base64.b64encode(blob).decode()
)
open(d + "/flow.mmd", "w", encoding="utf-8").write(
    "flowchart LR\n  甲[探针节点甲] --> 乙{探针判据乙}\n  乙 -->|探针分支丙| 丙(探针终点丙)\n"
)
open(d + "/note.txt", "w", encoding="utf-8").write(
    "探针纯文本回归用段落，用于确认文本直通没有被本次改动影响。\n"
)
PY
[ -s "$DIR/plain.drawio" ] && [ -s "$DIR/packed.drawio" ] || { echo "夹具生成失败"; exit 1; }

upload() { # $1=文件 $2=mime → 打印 "HTTP码 pageId"
  local out
  out=$(curl -s -m 120 -w $'\n%{http_code}' -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
    -F "file=@$1;type=${2:-application/octet-stream}" -F "spaceId=$SPACE" "$KH_BASE/uploads")
  local code=${out##*$'\n'}
  local pid
  pid=$(printf '%s' "${out%$'\n'*}" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("pageId",""))
except Exception: print("")')
  printf '%s %s' "$code" "$pid"
}

# 等 Worker 抽取 + 索引完成：以"按 pageId 能检索到"为收敛信号
settled() { # $1=pageId $2=关键词 → 0 命中 1 未命中
  local pid=$1 kw=$2 i body
  for i in $(seq 1 40); do
    body=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=$kw" --data-urlencode "limit=30" "$KH_BASE/search")
    if printf '%s' "$body" | python3 -c 'import json,sys
pid = sys.argv[1]
d = json.load(sys.stdin)
sys.exit(0 if any((it.get("pageId") or it.get("id")) == pid for it in d.get("items", [])) else 1)' "$pid"; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# ---- L-01 drawio 免描述上传（改动前会 400 索要 description） ----
read -r code pid <<<"$(upload "$DIR/plain.drawio")"
ids+=("$pid")
if [ "$code" = "201" ] && [ -n "$pid" ]; then ok "L-01 未压缩 drawio 免描述上传入库（page=${pid:0:8}）"
else no "L-01 未压缩 drawio 免描述上传入库" "HTTP $code ${pid:-无 pageId}"; fi

# ---- L-02 压缩 drawio 免描述上传 ----
read -r code pid2 <<<"$(upload "$DIR/packed.drawio")"
ids+=("$pid2")
if [ "$code" = "201" ] && [ -n "$pid2" ]; then ok "L-02 压缩 drawio 免描述上传入库（page=${pid2:0:8}）"
else no "L-02 压缩 drawio 免描述上传入库" "HTTP $code ${pid2:-无 pageId}"; fi

# ---- L-03/L-04 图内文字进入检索 ----
[ -n "$pid" ] && { settled "$pid" "分布式探针采集层" && ok "L-03 drawio 节点文字可检索" || no "L-03 drawio 节点文字可检索" "30 秒内未命中，正文可能没抽取"; }
[ -n "$pid2" ] && { settled "$pid2" "探针解析层" && ok "L-04 压缩页节点文字可检索" || no "L-04 压缩页节点文字可检索" "2 分钟内检索未命中"; }

# ---- L-05 抽取来源可追溯（parse.meta.engine=mxgraph，不是 OCR/描述兜底） ----
eng=$(curl -s -b "$KH_JAR" "$KH_BASE/pages/$pid" | python3 -c 'import json,sys
d = json.load(sys.stdin)
c = (d.get("page") or d).get("content") or {}
print((c.get("parse") or {}).get("meta", {}).get("engine", ""))')
if [ "$eng" = "mxgraph" ]; then ok "L-05 抽取元数据标明 mxgraph"
else no "L-05 抽取元数据标明 mxgraph" "实测 engine='${eng}'"; fi

# ---- L-06 连线端点解析成名字（不是 mxCell id） ----
link=$(curl -s -b "$KH_JAR" "$KH_BASE/pages/$pid" | python3 -c 'import json,sys
d = json.load(sys.stdin)
c = (d.get("page") or d).get("content") or {}
print(" ".join((p.get("text") or "") for p in c.get("pages", [])))')
case "$link" in
  *"分布式探针采集层 -> 探针解析层"*) ok "L-06 连线落成 名字 -> 名字" ;;
  *) no "L-06 连线落成 名字 -> 名字" "${link:0:200}" ;;
esac

# ---- L-07 mmd 免描述上传且源码即可检索 ----
read -r code pid3 <<<"$(upload "$DIR/flow.mmd")"
ids+=("$pid3")
if [ "$code" = "201" ] && [ -n "$pid3" ]; then ok "L-07 .mmd 免描述上传入库（page=${pid3:0:8}）"
else no "L-07 .mmd 免描述上传入库" "HTTP $code ${pid3:-无 pageId}"; fi
[ -n "$pid3" ] && { settled "$pid3" "探针节点甲" && ok "L-08 mermaid 源码可检索" || no "L-08 mermaid 源码可检索" "2 分钟内检索未命中"; }

# ---- L-09 既有文本直通不受影响（回归） ----
read -r code pid4 <<<"$(upload "$DIR/note.txt" "text/plain")"
ids+=("$pid4")
if [ "$code" = "201" ] && [ -n "$pid4" ]; then ok "L-09 纯文本上传回归（page=${pid4:0:8}）"
else no "L-09 纯文本上传回归" "HTTP $code ${pid4:-无 pageId}"; fi
[ -n "$pid4" ] && { settled "$pid4" "探针纯文本回归用段落" && ok "L-10 纯文本正文可检索" || no "L-10 纯文本正文可检索" "2 分钟内检索未命中"; }

# ---- L-11 清理：先软删再硬删，不给语料留垃圾（bulk-purge 只处理已软删的行） ----
for one in "${ids[@]}"; do
  [ -n "$one" ] && curl -s -o /dev/null -m 30 -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$one"
done
del=$(curl -s -m 60 -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H 'content-type: application/json' \
  -X POST -d "{\"ids\":[$(printf '\"%s\",' "${ids[@]}" | sed 's/,$//')]}" "$KH_BASE/pages/bulk-purge")
if printf '%s' "$del" | grep -qiE '"(deletedPages|candidates)"'; then
  left=$(curl -s -b "$KH_JAR" -G --data-urlencode "q=分布式探针采集层" --data-urlencode "limit=30" "$KH_BASE/search" |
    python3 -c 'import json,sys
pid = sys.argv[1]
d = json.load(sys.stdin)
print(sum(1 for it in d.get("items", []) if (it.get("pageId") or it.get("id")) == pid))' "$pid")
  [ "$left" = "0" ] && ok "L-11 测试页清理且检索不再命中（共 ${#ids[@]} 页）" || no "L-11 测试页清理" "仍有 $left 条命中"
else
  no "L-11 测试页清理" "${del:0:200}"
fi

rm -rf "$DIR"
printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" = "0" ] || exit 1
