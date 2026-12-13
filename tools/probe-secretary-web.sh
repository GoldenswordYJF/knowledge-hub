#!/usr/bin/env bash
# 小秘书 S1 Web 验收运行器（WSL 侧入口，实际探针跑在 Windows node.exe 上）：
# 管理员哈希仍为真实值：临时换占位密码 change_me_admin，trap 保证还原；夹具由探针自己删。
# 运行：wsl.exe -d ubuntu-fpga -- bash -lc 'bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-secretary-web.sh'
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
NODE="/mnt/c/Program Files/nodejs/node.exe"
WEB="${WEB:-http://127.0.0.1:5173}"
OUT="$ROOT/var/secretary-s1"; mkdir -p "$OUT"
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }

ORIG=""; SWAPPED=0
restore(){
  if [ "$SWAPPED" = "1" ]; then
    psql "UPDATE users SET password_hash='$ORIG' WHERE email='admin@kh.local'" >/dev/null
    NOW=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
    [ "$NOW" = "$ORIG" ] && echo HASH_RESTORED_OK || echo HASH_RESTORE_FAILED
  fi
}
trap restore EXIT

ORIG=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
[ -n "$ORIG" ] || { echo "取不到管理员哈希"; exit 1; }
TMPHASH=$(cd apps/api && node -e 'require("argon2").hash("change_me_admin").then(h=>console.log(h))')
psql "UPDATE users SET password_hash='$TMPHASH' WHERE email='admin@kh.local'" >/dev/null; SWAPPED=1

# Windows 侧 node.exe 直连不了 WSL:4000，登录与建夹具都走 :5173 反代。
"$NODE" "$(wslpath -w tools/probe-secretary-web.mjs)" "$WEB" "$WEB/api/v1"
RC=$?
echo "WEB_PROBE_RC=$RC"
# 探针失败必须让运行器也失败（否则 CI/人工都看不见）。
exit "$RC"
