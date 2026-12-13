#!/usr/bin/env bash
# Web 端问答富文本验收：用 API 造一条含行内/块级公式、mermaid、价格 $ 的笔记页，
# 阅读页与问答气泡共用同一个 Markdown 组件；headless Edge 断言 KaTeX 与 mermaid 渲染。
# 管理员哈希仍为真实值：临时换占位密码 + trap 还原；测试页结束后删除。
# 运行：wsl.exe -d ubuntu-fpga -- bash -lc 'bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-ai-rich-web.sh'
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
API="${API:-http://127.0.0.1:4000}"
WEB="${WEB:-http://127.0.0.1:5173}"
NODE="/mnt/c/Program Files/nodejs/node.exe"
OUT="$ROOT/var/ai-rich-web"
mkdir -p "$OUT"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }

ORIG_HASH=""; PID=""; SWAPPED=0
restore(){
  if [ "$SWAPPED" = "1" ]; then
    psql "UPDATE users SET password_hash='$ORIG_HASH' WHERE email='admin@kh.local'" >/dev/null
    NOW=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
    [ "$NOW" = "$ORIG_HASH" ] && echo "HASH_RESTORED_OK" || echo "HASH_RESTORE_FAILED"
  fi
  [ -n "$PID" ] && psql "DELETE FROM pages WHERE id='$PID'" >/dev/null
}
trap restore EXIT

ORIG_HASH=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
[ -n "$ORIG_HASH" ] || { echo "取不到管理员哈希"; exit 1; }
TMPHASH=$(cd apps/api && node -e 'require("argon2").hash("change_me_admin").then(h=>console.log(h))')
psql "UPDATE users SET password_hash='$TMPHASH' WHERE email='admin@kh.local'" >/dev/null
SWAPPED=1

source "$ROOT/tools/probe-lib.sh"
probe_login || { echo "登录失败"; exit 1; }
SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间"; exit 1; }

cat >/tmp/kh-ai-rich.md <<'MD'
# 公式与图表

行内公式 $E=mc^2$ 与 \(a^2+b^2=c^2\) 应渲染为数学排版。

$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$

价格 $5 和 $6 保持原样，不应被当成公式。

```mermaid
flowchart LR
  A[问题] --> B[检索] --> C[回答]
```
MD
BODY=$(python3 -c 'import json,sys;print(json.dumps({"spaceId":sys.argv[1],"title":"AI 富文本夹具 KRZ9903","type":"note","content":{"markdown":open("/tmp/kh-ai-rich.md",encoding="utf-8").read()}},ensure_ascii=False))' "$SPACE")
RESP=$(curl -s -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X POST -d "$BODY" "$API/pages")
PID=$(printf '%s' "$RESP" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("id") or (d.get("page") or {}).get("id") or "")')
chk "fixture" "yes" "$([ -n "$PID" ] && echo yes || echo no)"
[ -n "$PID" ] || { echo "$RESP" | head -c 400; exit 1; }

if "$NODE" tools/probe-ai-rich-web.mjs "$PID" "$WEB" "$WEB/api/v1" >"$OUT/probe.json" 2>"$OUT/probe.err"; then
  chk "rich-probe" "pass" "pass"
else
  chk "rich-probe" "pass" "fail"
  tail -6 "$OUT/probe.err" | sed 's/^/  /'
fi
grep -q '"pass": true' "$OUT/probe.json" || sed -n '1,60p' "$OUT/probe.json" | sed 's/^/  /'
rm -f /tmp/kh-ai-rich.md
echo "RESULT pass=$pass fail=$fail artifacts=$OUT"
exit $fail
