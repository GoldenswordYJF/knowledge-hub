#!/usr/bin/env bash
# /graph?mode=topic 现网形态抽查：接口返回的节点/边数、库内对照、待人工确认的合并候选数。
# 用法：bash tools/probe-topic-graph-live.sh [spaceId]（缺省取第一个有话题的空间）
set -uo pipefail
cd "$(dirname "$0")/.."
source tools/probe-lib.sh
sq() { docker exec kh-pg psql -U kh -d kh -At -c "$1"; }
SP="${1:-}"
probe_login || exit 1
[ -z "$SP" ] && SP=$(sq "SELECT space_id FROM kg_topics GROUP BY space_id ORDER BY count(*) DESC LIMIT 1")
echo "space=$SP"

curl -sN -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
  "$KH_BASE/graph?mode=topic&spaceIds=$SP&limit=400" > /tmp/kh-topic-graph.json
python3 - <<'PY'
import json
d = json.load(open("/tmp/kh-topic-graph.json", encoding="utf-8"))
nodes, edges = d.get("nodes", []), d.get("edges", [])
print("api_nodes=%d api_edges=%d" % (len(nodes), len(edges)))
if nodes:
    top = max(nodes, key=lambda x: x.get("degree", 0))
    print("top=%s level=%s docs=%s degree=%s" % (top.get("name"), top.get("level"), top.get("docs"), top.get("degree")))
    missing = [n.get("name") for n in nodes if not n.get("docs")]
    print("nodes_without_support_docs=%d" % len(missing))
kinds = {}
for e in edges:
    kinds[e.get("kind", "?")] = kinds.get(e.get("kind", "?"), 0) + 1
print("edge_kinds=%s" % sorted(kinds.items()))
PY

sq "SELECT 'db_topics='||count(*) FROM kg_topics WHERE space_id='$SP'"
sq "SELECT 'db_edges='||count(*) FROM kg_topic_edges e JOIN kg_topics t ON t.id = e.src_topic_id WHERE t.space_id='$SP'"
sq "SELECT 'merge_candidates='||count(*) FROM kg_topics WHERE space_id='$SP' AND merged_into IS NOT NULL"
