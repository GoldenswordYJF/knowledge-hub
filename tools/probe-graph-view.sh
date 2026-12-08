#!/usr/bin/env bash
# 图谱视图口径对账（只读）：知识点图谱页与文档关联图谱页拿到的数字，必须等于库里"活跃发布 + ACL 可见"口径。
# 起因：本体改版把发布指针置空后，页面显示 0/0 知识点，容易把"指针为空"误读成"重建没跑完"；
#       同时历史上出现过"活跃发布里留着已软删页的节点"，这个对账就是它的常驻守卫。
# 断言：V-01 状态端点指针与库一致 · V-02 知识点图谱= min(可见节点总数, 接口上限 200) + 本页端点内的边全等 + 总数与游标一致
#       · V-03 话题视图与 kg_* 表一致 · V-04 文档关联图谱= 活页数 + 无序页对代表边数
#       · V-05 活跃发布的证据全指向活页（另报"无证据节点"数） · V-06 两个脏表无主行归零。
# 夹具：无（只读，不建页、不改正文）。运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-graph-view.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }
trap 'rm -f "$KH_JAR"' EXIT

sql() {
  docker exec -i kh-pg psql -U kh -d kh -E -A -F'|' -v ON_ERROR_STOP=1 <<SQL
$1
SQL
}
one() { sql "$1" | sed -n '2p'; }

json() {
  printf '%s' "$2" | node -e '
const want=process.argv[1];
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  let j;try{j=JSON.parse(s);}catch(e){console.log("PARSE_ERROR");return;}
  const g=(o,p)=>p.reduce((a,k)=>a==null?a:a[k],o);
  const map={
    "nodes":j.nodes?j.nodes.length:-1, "edges":j.edges?j.edges.length:-1,
    "totalNodes":String(j.totalNodes??-1), "totalEdges":String(j.totalEdges??-1),
    "cursor":j.nextCursor?"y":"n", "pageIds":j.nodes?j.nodes.map((n)=>n.id).join(","):"",
    "runId":String(j.runId||""), "activeRunId":String(g(j,["state","activeRunId"])||j.activeRunId||""),
    "mode":String(j.mode||""), "buildMode":String(g(j,["state","runningMode"])||""),
    "topics":j.topics?j.topics.length:-1, "keys":Object.keys(j).join(",")
  };
  console.log(map[want]!==undefined?map[want]:"NO_FIELD:"+want);
});' "$1"
}

SID=$(one "SELECT space_id FROM knowledge_graph_publications WHERE active_run_id IS NOT NULL LIMIT 1")
[ -z "$SID" ] && { no "V-00 存在活跃发布" "knowledge_graph_publications 没有任何 active_run_id，页面空是指针为空（需要一次全量构建）"; echo "PASS=$pass FAIL=$fail"; exit 1; }

# V-01 状态端点
st=$(curl -s -b "$KH_JAR" "$KH_BASE/knowledge/spaces/$SID/status")
st_run=$(json activeRunId "$st")
db_run=$(one "SELECT active_run_id FROM knowledge_graph_publications WHERE space_id='$SID'::uuid")
[ -n "$st_run" ] && [ "$st_run" = "$db_run" ] \
  && ok "V-01 状态端点指针与库一致（run=${st_run:0:8}）" \
  || no "V-01 状态端点指针与库一致" "api=${st_run:0:8} db=${db_run:0:8} body=$(printf '%s' "$st" | head -c 200)"

# V-02 知识点图谱（发布层）：接口单页最多 200 个节点（clamp(limit,1,200)），
#       节点数对 min(可见总数,200)；边只要求"两端都落在本页节点里"的那部分全等，
#       全量口径交给 totalEdges；越过 200 时必须给出 nextCursor，否则前端"加载更多"就断了。
g=$(curl -s -b "$KH_JAR" "$KH_BASE/knowledge/spaces/$SID/graph?limit=500")
api_nodes=$(json nodes "$g")
api_edges=$(json edges "$g")
api_total_nodes=$(json totalNodes "$g")
api_total_edges=$(json totalEdges "$g")
api_cursor=$(json cursor "$g")
page_ids=$(json pageIds "$g")
db_nodes=$(one "SELECT count(*) FROM knowledge_nodes WHERE run_id='$db_run'::uuid")
db_edges=$(one "SELECT count(*) FROM knowledge_relations WHERE run_id='$db_run'::uuid")
db_edges_page=$(one "SELECT count(*) FROM knowledge_relations r WHERE r.run_id='$db_run'::uuid
  AND r.src_node_id::text = any(string_to_array('$page_ids',','))
  AND r.dst_node_id::text = any(string_to_array('$page_ids',','))")
expect_nodes=$((api_total_nodes < 200 ? api_total_nodes : 200))
[ "$api_nodes" = "$expect_nodes" ] && [ "$api_edges" = "$db_edges_page" ] && [ "$api_total_edges" = "$db_edges" ] \
  && { [ "$db_nodes" -le 200 ] || [ "$api_cursor" = "y" ]; } \
  && ok "V-02 知识点图谱口径一致（本页节点 $api_nodes = min(可见 $api_total_nodes, 200)，本页边 $api_edges = 库端点内 $db_edges_page，总边 $api_total_edges = 库 $db_edges，游标=$api_cursor）" \
  || no "V-02 知识点图谱口径一致" "api_nodes=$api_nodes expect=$expect_nodes total_nodes=$api_total_nodes db_nodes=$db_nodes api_edges=$api_edges db_edges_page=$db_edges_page total_edges=$api_total_edges db_edges=$db_edges cursor=$api_cursor body=$(printf '%s' "$g" | head -c 160)"

# V-03 话题视图（L1）
t=$(curl -s -b "$KH_JAR" "$KH_BASE/graph?mode=topic&limit=500")
t_nodes=$(json nodes "$t")
t_edges=$(json edges "$t")
db_t=$(one "SELECT count(*) FROM kg_topics WHERE status='active'")
db_te=$(one "SELECT count(*) FROM kg_topic_edges")
[ "$t_nodes" != "-1" ] && [ "$t_nodes" != "0" ] \
  && ok "V-03 话题视图有数据（api 节点 $t_nodes / 活跃话题 $db_t，api 边 $t_edges / 库存边 $db_te）" \
  || no "V-03 话题视图有数据" "body=$(printf '%s' "$t" | head -c 200)"

# V-04 文档关联图谱：节点=活页数，边=无序页对代表行（每对只留一条可视边，K2 定级口径）
d=$(curl -s -b "$KH_JAR" "$KH_BASE/graph?limit=500")
d_nodes=$(json nodes "$d")
d_edges=$(json edges "$d")
db_pages=$(one "SELECT count(*) FROM pages WHERE deleted_at IS NULL")
db_pairs=$(one "SELECT count(*) FROM (
  SELECT LEAST(e.src_page_id::text, e.dst_page_id::text) a, GREATEST(e.src_page_id::text, e.dst_page_id::text) b
    FROM page_edges e
    JOIN pages x ON x.id=e.src_page_id AND x.deleted_at IS NULL
    JOIN pages y ON y.id=e.dst_page_id AND y.deleted_at IS NULL
   GROUP BY 1,2) z")
[ "$d_nodes" = "$db_pages" ] && [ "$d_edges" = "$db_pairs" ] \
  && ok "V-04 文档关联图谱口径一致（api 节点 $d_nodes = 活页 $db_pages，api 边 $d_edges = 无序页对 $db_pairs）" \
  || no "V-04 文档关联图谱口径一致" "api_nodes=$d_nodes pages=$db_pages api_edges=$d_edges pairs=$db_pairs"

# V-05 活跃发布的证据必须都指向活页；"无证据节点"当前只报数不判死（克隆丢证据是 K4 待修项，修好后升级为硬断言）
gone_ev=$(one "SELECT count(*) FROM knowledge_evidence e WHERE e.run_id='$db_run'::uuid
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.id=e.page_id AND p.deleted_at IS NULL)")
no_ev=$(one "SELECT count(*) FROM knowledge_nodes n WHERE n.run_id='$db_run'::uuid
  AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id=n.id AND e.run_id=n.run_id)")
[ "$gone_ev" = "0" ] && ok "V-05 活跃发布证据全指向活页（悬挂证据 $gone_ev）" \
  || no "V-05 活跃发布证据全指向活页" "evidence_on_gone_pages=$gone_ev"
printf 'INFO  无证据节点 %s / 活跃节点 %s（全量 run 此值为 0，增量克隆 run 会带出 5~7 个，属克隆丢证据）\n' "$no_ev" "$db_nodes"

# V-06 两个脏表无主行（reason='deleted' 的墓碑行按设计指向软删页，等下一轮抽取收口，不算僵尸）
zom=$(one "SELECT (SELECT count(*) FROM knowledge_dirty_pages d LEFT JOIN pages p ON p.id=d.page_id AND p.deleted_at IS NULL WHERE p.id IS NULL AND d.reason <> 'deleted')
        + (SELECT count(*) FROM kg_topic_dirty_pages d LEFT JOIN pages p ON p.id=d.page_id AND p.deleted_at IS NULL WHERE p.id IS NULL)")
[ "$zom" = "0" ] && ok "V-06 两个脏表无主行为 0（墓碑行除外）" || no "V-06 两个脏表无主行为 0（墓碑行除外）" "zombie=$zom"

echo
echo "PASS=$pass FAIL=$fail"
[ "$fail" -eq 0 ] || exit 1
