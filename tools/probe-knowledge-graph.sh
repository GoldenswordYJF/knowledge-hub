#!/usr/bin/env bash
# 知识点图谱端到端探针：真实抽取、证据、审核、增量克隆与自清理。
set -uo pipefail
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
TMP=$(mktemp -d)
SPACE_ID=""
PAGE_IDS=""
RUN_ID=""
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>/dev/null | tr -d '\r'; }
get() { curl -sS -b "$KH_JAR" "$@"; }
post() { curl -sS -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H 'content-type: application/json' "$@"; }
cleanup() {
  local rc=$?
  trap - EXIT
  if [ -n "$SPACE_ID" ] && [ "${KEEP_KG_PROBE:-0}" != 1 ]; then
    if ! docker exec kh-pg psql -q -v ON_ERROR_STOP=1 -U kh -d kh -c "DELETE FROM spaces WHERE id='$SPACE_ID' AND name LIKE 'KG 探针 %'" >/dev/null; then
      printf 'FAIL  探针空间自清理 space=%s\n' "$SPACE_ID"
      rc=1
    fi
  fi
  rm -rf "$TMP"
  exit "$rc"
}
trap cleanup EXIT
wait_published() {
  local wanted="$1" status="" i
  for i in $(seq 1 900); do
    get "$KH_BASE/knowledge/spaces/$SPACE_ID/status" > "$TMP/status.json"
    status=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));r=d.get("running") or {};print(r.get("status", ""));print(d.get("active",{}).get("id", "") if d.get("active") else "", file=sys.stderr)' "$TMP/status.json" 2>/dev/null)
    if [ "$status" = "failed" ]; then return 1; fi
    if get "$KH_BASE/knowledge/spaces/$SPACE_ID/runs?limit=100" | python3 -c 'import json,sys;d=json.load(sys.stdin);sys.exit(0 if any(r["id"]==sys.argv[1] and r["status"]=="published" for r in d["items"]) else 1)' "$wanted"; then return 0; fi
    sleep 2
  done
  return 1
}

probe_login || { echo '登录失败'; exit 1; }
RUN=$(date +%s)
created=$(post -X POST -d "{\"name\":\"KG 探针 $RUN\"}" "$KH_BASE/spaces")
SPACE_ID=$(printf '%s' "$created" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id", ""))')
[ -n "$SPACE_ID" ] || { echo '探针空间创建失败'; exit 1; }

page1='# Zynq 系统架构

🚀 Zynq-7000 是一种 SoC。它包含 ARM Cortex-A9 双核处理器和 FPGA 可编程逻辑。
Zynq-7000 使用 AXI 总线。PS 通过 AXI 总线访问 PL。PL 时钟频率为 100 MHz，数据吞吐不得超过 800 MB/s。频率指标记录为 PL 时钟频率。'
page2='# Zynq 处理系统

Zynq-7000 的 PS 包含 ARM Cortex-A9 双核处理器。
PS 使用 AXI 总线连接 PL。AXI 总线连接 PS 与 PL。PL 时钟频率为 100 MHz，它是一项具名指标。'
for text in "$page1" "$page2"; do
  body=$(python3 -c 'import json,sys;print(json.dumps({"spaceId":sys.argv[1],"title":"KG 探针页面 "+sys.argv[2],"content":{"markdown":sys.argv[3]}}))' "$SPACE_ID" "$RUN" "$text")
  response=$(post -X POST -d "$body" "$KH_BASE/pages")
  PAGE_IDS="$PAGE_IDS $(printf '%s' "$response" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id", ""))')"
done
for i in $(seq 1 60); do
  [ "$(sq "SELECT count(*) FROM pages p JOIN chunks c ON c.page_id=p.id WHERE p.space_id='$SPACE_ID' AND p.indexed_revision=p.revision")" -ge 2 ] && break
  sleep 2
done

build=$(post -X POST -d '{"full":true}' "$KH_BASE/knowledge/spaces/$SPACE_ID/build")
RUN_ID=$(printf '%s' "$build" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("runId", ""))')
if [ -z "$RUN_ID" ]; then
  RUN_ID=$(get "$KH_BASE/knowledge/spaces/$SPACE_ID/status" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("running") or {}).get("id", ""))')
fi
if [ -n "$RUN_ID" ] && wait_published "$RUN_ID"; then
  ok "KG-01 全量构建发布 run=$RUN_ID"
  printf 'INFO space=%s run=%s status=%s\n' "$SPACE_ID" "$RUN_ID" "$(get "$KH_BASE/knowledge/spaces/$SPACE_ID/status")"
else
  no 'KG-01 全量构建发布' "响应 $(printf '%s' "$build" | cut -c1-300)"
  printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
  exit 1
fi

get "$KH_BASE/knowledge/spaces/$SPACE_ID/graph?limit=200" > "$TMP/graph.json"
summary=$(python3 - "$TMP/graph.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); ids={n['id'] for n in d['nodes']}
bad=sum(e['src']['id'] not in ids or e['dst']['id'] not in ids for e in d['edges'])
shared=sum(n['pageCount']>=2 for n in d['nodes'])
print(f"{len(ids)}|{len(d['edges'])}|{bad}|{shared}|{d['totalNodes']}|{d['totalEdges']}")
PY
)
IFS='|' read -r nodes edges bad shared totalNodes totalEdges <<< "$summary"
if [ "${nodes:-0}" -ge 4 ] && [ "${edges:-0}" -ge 2 ] && [ "$bad" = 0 ] && [ "${shared:-0}" -ge 1 ]; then
  ok "KG-02 图谱载荷：$nodes 节点 / $edges 边 / $shared 个跨页共享节点，端点自洽"
else
  no 'KG-02 图谱载荷' "nodes=$nodes edges=$edges badEndpoints=$bad shared=$shared totals=$totalNodes/$totalEdges"
  printf 'INFO graph=%s\n' "$(cut -c1-4000 "$TMP/graph.json")"
  printf 'INFO stats=%s\n' "$(sq "SELECT stats::text FROM knowledge_graph_runs WHERE id='$RUN_ID'")"
  if [ "${edges:-0}" -lt 2 ]; then
    printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
    exit 1
  fi
fi

clock_identity=$(python3 - "$TMP/graph.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
nodes=[n for n in d['nodes'] if n['normalizedName']=='pl 时钟频率']
print(len(nodes), max((n['pageCount'] for n in nodes), default=0), '|'.join(n['sense'] for n in nodes))
PY
)
IFS=' ' read -r clock_count clock_pages clock_senses <<< "$clock_identity"
if [ "${clock_count:-0}" = 1 ] && [ "${clock_pages:-0}" -ge 2 ]; then
  ok "KG-02b 同名跨页知识点唯一合并：PL 时钟频率 / $clock_senses"
else
  no 'KG-02b 同名跨页知识点唯一合并' "count=$clock_count pages=$clock_pages senses=$clock_senses"
fi

node_id=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d["nodes"][0]["id"])' "$TMP/graph.json")
get "$KH_BASE/knowledge/nodes/$node_id" > "$TMP/node.json"
evidence=$(python3 - "$TMP/node.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); e=d['evidence']
print(len(e), all(x['quote'] and x['startOffset']>=0 and x['endOffset']>x['startOffset'] and x['pageTitle'] for x in e))
PY
)
read -r evidence_n evidence_ok <<< "$evidence"
hash_bad=$(sq "SELECT count(*) FROM knowledge_evidence e WHERE quote_hash<>encode(sha256(convert_to(quote,'UTF8')),'hex') OR end_offset<=start_offset")
if [ "${evidence_n:-0}" -gt 0 ] && [ "$evidence_ok" = True ] && [ "${hash_bad:-1}" = 0 ]; then
  ok "KG-03 节点证据：$evidence_n 条可追溯引用，偏移与 SHA-256 全量校验通过"
else
  no 'KG-03 节点证据' "count=$evidence_n fields=$evidence_ok badHashes=$hash_bad"
fi

relation_count=$(sq "SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id WHERE r.run_id='$RUN_ID'")
relation_bad=$(sq "SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id JOIN knowledge_evidence se ON se.id=re.src_evidence_id JOIN chunks c ON c.id=se.chunk_id WHERE r.run_id='$RUN_ID' AND (re.quote_hash<>encode(sha256(convert_to(re.quote,'UTF8')),'hex') OR re.end_offset<=re.start_offset OR substr(c.text,re.start_offset+1,re.end_offset-re.start_offset)<>re.quote)")
if [ "${relation_count:-0}" -gt 0 ] && [ "${relation_bad:-1}" = 0 ]; then
  ok "KG-03b 关系证据：$relation_count 条关系自身引用的偏移与 SHA-256 全量校验通过"
else
  no 'KG-03b 关系证据' "badRelationEvidence=$relation_bad"
fi

immutable=$(docker exec kh-pg psql -q -tA -U kh -d kh -c "BEGIN; UPDATE knowledge_evidence SET quote='篡改' WHERE id=(SELECT id FROM knowledge_evidence LIMIT 1); ROLLBACK" 2>&1 | tr -d '\r')
if printf '%s' "$immutable" | grep -qi 'immutable'; then
  ok 'KG-04 数据库触发器阻止证据篡改'
else
  no 'KG-04 证据不可变触发器' "$immutable"
fi

key=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d["edges"][0]["key"])' "$TMP/graph.json")
db_quote=$(sq "SELECT re.quote FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id WHERE r.relation_key='$key' LIMIT 1")
api_quote=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["edges"][0]["evidence"]["quote"])' "$TMP/graph.json")
if [ -n "$db_quote" ] && [ "$api_quote" = "$db_quote" ]; then
  ok 'KG-03c 关系证据 API：返回抽取时保存的关系自身引用'
else
  no 'KG-03c 关系证据 API' "apiLength=${#api_quote} dbLength=${#db_quote}"
fi
reject=$(post -X POST -d '{"status":"rejected","note":"probe"}' "$KH_BASE/knowledge/relations/$key/review")
get "$KH_BASE/knowledge/spaces/$SPACE_ID/graph?limit=200" > "$TMP/rejected.json"
hidden=$(python3 -c 'import json,sys;print(sys.argv[2] not in {e["key"] for e in json.load(open(sys.argv[1]))["edges"]})' "$TMP/rejected.json" "$key")
post -X POST -d '{"status":"pending"}' "$KH_BASE/knowledge/relations/$key/review" >/dev/null
if printf '%s' "$reject" | grep -q '"ok":true' && [ "$hidden" = True ]; then
  ok 'KG-05 关系审核覆盖层生效且可恢复，未改写运行证据'
else
  no 'KG-05 关系审核覆盖层' "response=$reject hidden=$hidden"
fi

first_page=$(printf '%s' "$PAGE_IDS" | awk '{print $1}')
body=$(python3 -c 'import json,sys;print(json.dumps({"content":{"markdown":"# Zynq 更新\n\nZynq-7000 的 PS 通过 AXI 总线访问 PL。PL 时钟频率为 125 MHz。"}}))' "$first_page")
post -X PUT -d "$body" "$KH_BASE/pages/$first_page/content" >/dev/null
for i in $(seq 1 60); do
  [ "$(sq "SELECT count(*) FROM chunks c JOIN pages p ON p.id=c.page_id WHERE p.id='$first_page' AND c.index_version=p.index_version AND p.indexed_revision=p.revision")" -ge 1 ] && break
  sleep 2
done
build2=$(post -X POST -d '{}' "$KH_BASE/knowledge/spaces/$SPACE_ID/build")
RUN_ID2=$(printf '%s' "$build2" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("runId", ""))')
if [ -z "$RUN_ID2" ]; then
  RUN_ID2=$(get "$KH_BASE/knowledge/spaces/$SPACE_ID/status" | python3 -c 'import json,sys;d=json.load(sys.stdin);print((d.get("running") or {}).get("id", ""))')
fi
if [ -n "$RUN_ID2" ] && wait_published "$RUN_ID2"; then
  mode=$(sq "SELECT stats->>'mode' FROM knowledge_graph_runs WHERE id='$RUN_ID2'")
  cloned=$(sq "SELECT stats->>'clonedEvidence' FROM knowledge_graph_runs WHERE id='$RUN_ID2'")
  if [ "$mode" = incremental ] && [ "${cloned:-0}" -gt 0 ]; then
    ok "KG-06 增量构建：保留 $cloned 条未变页面证据并发布新版本"
  else
    no 'KG-06 增量构建' "mode=$mode cloned=$cloned"
  fi
else
  no 'KG-06 增量构建' "响应 $(printf '%s' "$build2" | cut -c1-300)"
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
