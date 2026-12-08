#!/usr/bin/env bash
# 删完孤儿会话后的抽查：列表接口正常、库里无死引用、无孤儿消息/引用。
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || { echo "登录失败"; exit 1; }
code=$(curl -s -o /tmp/_sess_list.json -w '%{http_code}' -b "$KH_JAR" "$KH_BASE/ai/sessions?limit=500")
db_n=$(docker exec -i kh-pg psql -U kh -d kh -tA -c "SELECT count(*) FROM chat_sessions" | tr -d '\r')
dangling=$(docker exec -i kh-pg psql -U kh -d kh -tA -c "SELECT count(*) FROM chat_sessions s WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(s.scope->'spaceIds') e(x) WHERE NOT EXISTS (SELECT 1 FROM spaces sp WHERE sp.id = e.x::uuid))" | tr -d '\r')
orph_msg=$(docker exec -i kh-pg psql -U kh -d kh -tA -c "SELECT count(*) FROM chat_messages m WHERE NOT EXISTS (SELECT 1 FROM chat_sessions s WHERE s.id = m.session_id)" | tr -d '\r')
orph_cit=$(docker exec -i kh-pg psql -U kh -d kh -tA -c "SELECT count(*) FROM message_citations c WHERE NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.id = c.message_id)" | tr -d '\r')
api_n=$(python3 -c "import json;d=json.load(open('/tmp/_sess_list.json'));print(len(d.get('items',d) if isinstance(d,dict) else d))" 2>/dev/null || echo "?")
echo "GET /ai/sessions http=$code 接口条数=$api_n 库内会话=$db_n"
echo "残留死引用会话=$dangling 孤儿消息=$orph_msg 孤儿引用=$orph_cit"
[ "$code" = "200" ] && [ "$dangling" = "0" ] && [ "$orph_msg" = "0" ] && [ "$orph_cit" = "0" ] && echo "SESSION_PURGE_CHECK pass" || echo "SESSION_PURGE_CHECK fail"
