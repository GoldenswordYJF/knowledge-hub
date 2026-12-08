#!/usr/bin/env bash
# 现网验证「正文空/截断 → 不补占位、直接降级检索」：
# 临时把 chat 路由压成 max_tokens=40 且开思考（思维链吃满预算，正文必然为空或截断），
# 跑问答探针的降级模式，然后无条件还原原参数并复跑正常模式。
set -uo pipefail
cd "$(dirname "$0")/.."
sq() { docker exec kh-pg psql -U kh -d kh -At -c "$1"; }

ORIG=$(sq "SELECT params::text FROM model_routes WHERE purpose='chat'")
[ -z "$ORIG" ] && { echo "没找到 chat 路由"; exit 1; }
echo "原参数: $ORIG"
restore() { sq "UPDATE model_routes SET params='$ORIG'::jsonb WHERE purpose='chat'" >/dev/null && echo "已还原: $(sq "SELECT params::text FROM model_routes WHERE purpose='chat'")"; }
trap restore EXIT

sq "UPDATE model_routes SET params='{\"max_tokens\":40,\"temperature\":0.2,\"enable_thinking\":true}'::jsonb WHERE purpose='chat'" >/dev/null
echo "== 降级模式 =="
KH_QA_EXPECT_DEGRADED=1 node tools/probe-chat-qa.mjs 2>&1 | tail -11
restore
trap - EXIT
echo "== 正常模式（还原后复跑）=="
node tools/probe-chat-qa.mjs 2>&1 | tail -10
