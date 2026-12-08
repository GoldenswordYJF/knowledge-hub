#!/usr/bin/env bash
# 多轮追问回归：超长文档内问答与全库问答都必须让短追问继承上一轮主题。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-chat-context.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
SESSIONS=""
cleanup() {
  local id
  for id in $SESSIONS; do
    curl -s -o /dev/null -X DELETE -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" "$KH_BASE/ai/sessions/$id"
  done
  rm -f "$KH_JAR"
}
trap cleanup EXIT
probe_login || exit 1

PAGE_ID=$(curl -s -b "$KH_JAR" -G --data-urlencode 'q=ug585-Zynq-7000-TRM' --data-urlencode 'limit=5' "$KH_BASE/search" |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(next((x["pageId"] for x in d.get("items",[]) if "ug585-Zynq-7000-TRM" in x.get("title","")), ""))')
[ -n "$PAGE_ID" ] || { echo 'FAIL  未找到 ug585-Zynq-7000-TRM.pdf'; exit 1; }

ask_metrics() {
  local endpoint="$1" payload="$2"
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "$payload" --max-time 180 "$KH_BASE$endpoint" |
    python3 -c '
import json, sys
answer, titles, errors = [], [], []
meta, done = {}, {}
event = None
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.startswith("event:"): event = line[6:].strip()
    elif line.startswith("data:"):
        try: data = json.loads(line[5:].strip())
        except Exception: continue
        if event == "meta": meta = data
        elif event == "delta": answer.append(str(data.get("text", "")))
        elif event == "citations": titles.extend(str(c.get("title", "")) for c in data.get("items", []))
        elif event == "done": done = data
        elif event == "error": errors.append(str(data.get("message", "")))
print(json.dumps({"answer": "".join(answer), "titles": titles, "errors": errors,
                  "session": meta.get("sessionId", ""), "noAnswer": bool(meta.get("noAnswer")),
                  "verified": bool(done.get("verified"))}, ensure_ascii=False))
'
}

payload() {
  python3 -c 'import json,sys; args=sys.argv[1:]; d={"message":args[0]};
if len(args)>1 and args[1]: d["pageId"]=args[1]
if len(args)>2 and args[2]: d["sessionId"]=args[2]
print(json.dumps(d))' "$@"
}

assert_metrics() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, sys
m = json.loads(sys.argv[1])
kind, title = sys.argv[2], sys.argv[3]
text = m["answer"]
if kind == "page-first":
    ok = "zynq" in text.lower() and "soc" in text.lower() and any(title in t for t in m["titles"])
elif kind == "page-followup":
    ok = ("知识库中未找到相关内容" not in text and "特性" in text
          and any(x in text for x in ("ARM", "FPGA", "PS", "PL", "Cortex", "I/O"))
          and any(title in t for t in m["titles"]))
elif kind == "global-first":
    ok = "lidar" in text.lower() and any(title.lower() in t.lower() for t in m["titles"])
else:
    ok = ("知识库中未找到相关内容" not in text
          and any(x.lower() in text.lower() for x in ("技术", "ikd", "slam", "体素", "回环", "建图"))
          and any(title.lower() in t.lower() for t in m["titles"]))
ok = ok and not m["errors"] and m["verified"] and not m["noAnswer"]
print(json.dumps({"answer": text[:240], "titles": m["titles"], "errors": m["errors"],
                  "verified": m["verified"], "noAnswer": m["noAnswer"]}, ensure_ascii=False))
sys.exit(0 if ok else 1)
PY
}

pass=0
fail=0
remember_session() {
  local id
  id=$(printf '%s' "$1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["session"])')
  case " $SESSIONS " in *" $id "*) ;; *) [ -z "$id" ] || SESSIONS="$SESSIONS $id" ;; esac
}

metrics=$(ask_metrics /ai/page-ask "$(payload 'zynq7000是什么' "$PAGE_ID")")
remember_session "$metrics"
if assert_metrics "$metrics" page-first 'ug585-Zynq-7000-TRM'; then
  echo 'PASS  文档内首问：Zynq-7000 定义与引用'; pass=$((pass + 1))
else
  echo 'FAIL  文档内首问'; fail=$((fail + 1))
fi
session=$(printf '%s' "$metrics" | python3 -c 'import json,sys;print(json.load(sys.stdin)["session"])')
metrics=$(ask_metrics /ai/page-ask "$(payload '有哪些特性' "$PAGE_ID" "$session")")
if assert_metrics "$metrics" page-followup 'ug585-Zynq-7000-TRM'; then
  echo 'PASS  文档内追问：有哪些特性 → 继承 Zynq-7000 主题'; pass=$((pass + 1))
else
  echo 'FAIL  文档内追问：有哪些特性'; fail=$((fail + 1))
fi

metrics=$(ask_metrics /ai/chat "$(payload 'lidar slam有哪些技术')")
remember_session "$metrics"
if assert_metrics "$metrics" global-first 'LiDAR SLAM'; then
  echo 'PASS  全库首问：LiDAR SLAM 定义与引用'; pass=$((pass + 1))
else
  echo 'FAIL  全库首问'; fail=$((fail + 1))
fi
session=$(printf '%s' "$metrics" | python3 -c 'import json,sys;print(json.load(sys.stdin)["session"])')
metrics=$(ask_metrics /ai/chat "$(payload '有哪些技术' '' "$session")")
if assert_metrics "$metrics" global-followup 'LiDAR SLAM'; then
  echo 'PASS  全库追问：有哪些技术 → 继承 LiDAR SLAM 主题'; pass=$((pass + 1))
else
  echo 'FAIL  全库追问：有哪些技术'; fail=$((fail + 1))
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
