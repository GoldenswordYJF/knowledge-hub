#!/usr/bin/env bash
# 探针公共部分：管理员登录 + 会话 Cookie/CSRF。需在能直连 API 的环境里运行（WSL 内用 127.0.0.1）。
# 用法：source tools/probe-lib.sh; probe_login; probe_chat "问题"; probe_search "关键词"
KH_BASE="${KH_BASE:-http://127.0.0.1:4000}"
KH_EMAIL="${KH_EMAIL:-admin@kh.local}"
KH_PASSWORD="${KH_PASSWORD:-change_me_admin}"
KH_JAR="$(mktemp)"

probe_login() {
  local hdr status retry attempt
  for attempt in 1 2 3; do
    hdr=$(curl -s -D - -o /dev/null -c "$KH_JAR" -H 'content-type: application/json' \
      -d "{\"email\":\"$KH_EMAIL\",\"password\":\"$KH_PASSWORD\"}" "$KH_BASE/auth/login")
    KH_CSRF=$(printf '%s' "$hdr" | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: kh_csrf=\([^;]*\).*/\1/p' | tail -1)
    [ -n "$KH_CSRF" ] && return 0
    status=$(printf '%s' "$hdr" | tr -d '\r' | sed -n '1s/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p')
    [ "$status" = "429" ] && [ "$attempt" -lt 3 ] || break
    retry=$(printf '%s' "$hdr" | tr -d '\r' | sed -n 's/^[Rr]etry-[Aa]fter: *\([0-9]*\).*/\1/p' | tail -1)
    printf 'probe_login: 登录限流，等待 %ss 后重试\n' "${retry:-60}" >&2
    sleep "$((${retry:-60} + 1))"
  done
  echo "probe_login: 登录失败（无 kh_csrf）" >&2
  return 1
}

_json() { python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))'; }

# 问答 SSE：打印正文与引用卡片标题；退出码 0=有回答，3=未找到
probe_chat() {
  printf 'Q: %s\n' "$1"
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"message\":$(printf '%s' "$1" | _json)}" "$KH_BASE/ai/chat" |
    grep -E '^(event|data)' |
    python3 -c '
import sys, json
ev = None
found = False
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.startswith("event:"): ev = line[6:].strip()
    elif not line.startswith("data:"): continue
    try: d = json.loads(line[5:].strip())
    except Exception: d = {}
    if ev == "delta": print("   A:", str(d.get("text", "")).replace("\n", " ")[:200])
    elif ev == "citations":
        items = d.get("items", [])
        print("   CARDS:", [ (c.get("title") or "")[:30] for c in items ])
        found = bool(items)
    elif ev == "error": print("   ERR:", json.dumps(d, ensure_ascii=False)[:200])
sys.exit(0 if found else 3)
'
}

probe_page_ask() {
  printf 'Q(page %s): %s\n' "${1:0:8}" "$2"
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"pageId\":\"$1\",\"message\":$(printf '%s' "$2" | _json)}" "$KH_BASE/ai/page-ask" |
    grep -E '^(event|data)' |
    python3 -c '
import sys, json
ev = None
for line in sys.stdin:
    line = line.rstrip("\n")
    if line.startswith("event:"): ev = line[6:].strip()
    elif not line.startswith("data:"): continue
    try: d = json.loads(line[5:].strip())
    except Exception: d = {}
    if ev == "delta": print("   A:", str(d.get("text", "")).replace("\n", " ")[:200])
    elif ev == "citations": print("   CARDS:", [ (c.get("title") or "")[:30] for c in d.get("items", []) ])
    elif ev == "error": print("   ERR:", json.dumps(d, ensure_ascii=False)[:200])
'
}

# 检索：打印名次、分值、命中来源徽标、标题
probe_search() {
  printf 'Q: %s\n' "$1"
  curl -sN -b "$KH_JAR" -G --data-urlencode "q=$1" --data-urlencode "limit=${2:-6}" "$KH_BASE/search" |
    python3 -c '
import sys, json
d = json.load(sys.stdin)
for it in d.get("items", []):
    print("  ", round(float(it.get("score", 0)), 4), it.get("badges"), (it.get("title") or "")[:40])
'
}

# 检索（参数原样转给 curl -G，便于带 kind/since/until）：首行打印条数，其后打印每条
probe_search_get() {
  curl -sN -b "$KH_JAR" -G "$@" "$KH_BASE/search" |
    python3 -c '
import sys, json
d = json.load(sys.stdin)
# 探针会反复上传同一夹具（如扫描件 L-01），同名页按标题去重，避免计数随复跑漂移。
seen = set()
items = []
for it in d.get("items", []):
    t = it.get("title") or ""
    if t in seen:
        continue
    seen.add(t)
    items.append(it)
print("N=%d" % len(items))
for it in items:
    print("  ", round(float(it.get("score", 0)), 4), it.get("badges"),
          (it.get("title") or "")[:40], (it.get("createdAt") or "")[:10])
'
}

# HTTP 状态码（用于断言 400 等入参校验）
probe_status() {
  curl -s -o /dev/null -w '%{http_code}' -b "$KH_JAR" -G "$@" "$KH_BASE/search"
}
