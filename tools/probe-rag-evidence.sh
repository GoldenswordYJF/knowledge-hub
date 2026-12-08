#!/usr/bin/env bash
# LiDAR SLAM 正文问句必须保留原始语义，标题直接命中不得被无答案阈值清空。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-rag-evidence.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1

SESSIONS=""
cleanup() {
  local id
  for id in $SESSIONS; do
    curl -s -o /dev/null -X DELETE -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" "$KH_BASE/ai/sessions/$id"
  done
  rm -f "$KH_JAR"
}
trap cleanup EXIT

chat_metrics() {
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"message\":$(printf '%s' "$1" | _json)}" --max-time 180 "$KH_BASE/ai/chat" |
    python3 -c '
import json, sys
answer, titles, errors = [], [], []
session = ""
verified = False
no_answer = False
event = None
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.startswith("event:"):
        event = line[6:].strip()
    elif line.startswith("data:"):
        try: data = json.loads(line[5:].strip())
        except Exception: continue
        if event == "meta":
            session = data.get("sessionId", "")
            no_answer = bool(data.get("noAnswer"))
        elif event == "delta": answer.append(str(data.get("text", "")))
        elif event == "citations": titles.extend(str(c.get("title", "")) for c in data.get("items", []))
        elif event == "done": verified = bool(data.get("verified"))
        elif event == "error": errors.append(str(data.get("message", "")))
print(json.dumps({"answer": "".join(answer), "titles": titles, "errors": errors,
                  "session": session, "verified": verified, "noAnswer": no_answer}, ensure_ascii=False))
'
}

assert_metrics() {
  python3 - "$1" "$2" <<'PY'
import json, sys
m = json.loads(sys.argv[1])
mode = sys.argv[2]
no_answer_text = "知识库中未找到相关内容"
if mode == "hit":
    ok = (not m["errors"] and no_answer_text not in m["answer"] and m["titles"]
          and any("lidar" in t.lower() and "slam" in t.lower() for t in m["titles"])
          and m["verified"] and not m["noAnswer"])
else:
    ok = (not m["errors"] and no_answer_text in m["answer"] and not m["titles"]
          and m["verified"])
print(json.dumps(m, ensure_ascii=False))
sys.exit(0 if ok else 1)
PY
}

pass=0
fail=0
for run in 1 2; do
  metrics=$(chat_metrics "lidar slam有哪些技术")
  session=$(printf '%s' "$metrics" | python3 -c 'import json,sys;print(json.load(sys.stdin)["session"])')
  [ -z "$session" ] || SESSIONS="$SESSIONS $session"
  if assert_metrics "$metrics" hit; then
    printf 'PASS  LiDAR SLAM 原句第 %d 次：正确召回并引用\n' "$run"
    pass=$((pass + 1))
  else
    printf 'FAIL  LiDAR SLAM 原句第 %d 次\n' "$run"
    fail=$((fail + 1))
  fi
done

metrics=$(chat_metrics "火星咖啡配方")
session=$(printf '%s' "$metrics" | python3 -c 'import json,sys;print(json.load(sys.stdin)["session"])')
[ -z "$session" ] || SESSIONS="$SESSIONS $session"
if assert_metrics "$metrics" miss; then
  printf 'PASS  无关问句：仍未找到且无引用\n'
  pass=$((pass + 1))
else
  printf 'FAIL  无关问句\n'
  fail=$((fail + 1))
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
