#!/usr/bin/env bash
# 对指定页强制走一次人工识别（forceOcr），打印识别前后的正文字数、任务结论与话题是否跟上。
# 用法：bash tools/ocr-force-page.sh <pageId>
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
PAGE="${1:-}"
[ -n "$PAGE" ] || { echo "用法: bash tools/ocr-force-page.sh <pageId>"; exit 2; }
sql() { docker exec -i kh-pg psql -U kh -d kh -q -tA -c "$1" 2>&1 | tr -d '\r'; }
tex() { sql "SELECT coalesce(sum(length(x->>'text')),0) FROM pages p left join lateral jsonb_array_elements(p.content->'pages') x on true WHERE p.id='$1'::uuid"; }
rev() { sql "SELECT revision FROM pages WHERE id='$1'::uuid"; }
before="$(tex "$PAGE")/$(rev "$PAGE")"
probe_login || exit 1
resp=$(curl -s -m 60 -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X POST "$KH_BASE/admin/pages/$PAGE/rebuild-index" -d '{"scope":"page","forceOcr":"ocr"}')
jid=$(printf '%s' "$resp" | sed -n 's/.*"jobId":"\([^"]*\)".*/\1/p')
[ -n "$jid" ] || { echo "入队失败: $resp"; exit 1; }
echo "job=$jid (识别前 text/rev=$before)"
st=""
for i in $(seq 1 60); do
  sleep 4
  st=$(sql "SELECT status||' '||coalesce(error_code,'-')||' '||left(coalesce(error_message,''),120) FROM ingestion_jobs WHERE id='$jid'::uuid")
  case "$st" in ready*|failed*|cancelled*) break ;; esac
done
echo "任务: $st"
after="$(tex "$PAGE")/$(rev "$PAGE")"
echo "识别后 text/rev=$after"
echo "chunks=$(sql "SELECT count(*) FROM chunks WHERE page_id='$PAGE'::uuid AND embedding IS NOT NULL") 正文样例: $(sql "SELECT left(regexp_replace(coalesce(string_agg(x->>'text',' '),'\s+',' ','g'),160) FROM pages p left join lateral jsonb_array_elements(p.content->'pages') x on true WHERE p.id='$PAGE'::uuid")"
echo "脏行=$(sql "SELECT count(*) FROM kg_topic_dirty_pages WHERE page_id='$PAGE'::uuid") 已有话题=$(sql "SELECT count(*) FROM kg_topic_docs d WHERE d.page_id='$PAGE'::uuid")"
