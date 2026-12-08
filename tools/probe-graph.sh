#!/usr/bin/env bash
# 知识图谱探针：向量质心 / 三类边不变量 / 软删清理 / related 排序 / 入参校验 /
# 增量双链（含歧义跳过）/ 重建幂等 / 跨空间开关（改后复原）。
# 运行（WSL 内直连 API 与 kh-pg）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-graph.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
TMP=$(mktemp -d)
PROBE_PAGE=""
AMB_IDS=""
cleanup() {
  if [ -n "$PROBE_PAGE" ]; then
    curl -s -o /dev/null -X DELETE -b "$KH_JAR" -H "x-csrf-token: ${KH_CSRF:-}" "$KH_BASE/pages/$PROBE_PAGE"
    docker exec kh-pg psql -q -U kh -d kh -c "DELETE FROM pages WHERE id='$PROBE_PAGE'" >/dev/null 2>&1
  fi
  for id in $AMB_IDS; do
    docker exec kh-pg psql -q -U kh -d kh -c "DELETE FROM pages WHERE id='$id'" >/dev/null 2>&1
  done
  rm -rf "$TMP"
}
trap cleanup EXIT
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>/dev/null | tr -d '\r'; }
q1() { sq "$1" | head -1; }
get() { curl -sS -b "$KH_JAR" "$@"; }
code() { curl -s -o /dev/null -w '%{http_code}' -b "$KH_JAR" "$@"; }
patch_graph() { curl -s -o /dev/null -w '%{http_code}' -X PATCH -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" \
  -H "content-type: application/json" -d "{\"graph\":{\"crossSpace\":$1}}" "$KH_BASE/admin/settings"; }
rebuild() { curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" \
  -d '{}' "$KH_BASE/admin/graph/rebuild"; }
rb_edges() { printf '%s' "$1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["edges"])' 2>/dev/null; }
cross_edges() { q1 "SELECT count(*) FROM page_edges e JOIN pages a ON a.id=e.src_page_id JOIN pages b ON b.id=e.dst_page_id WHERE a.space_id<>b.space_id"; }

probe_login || { echo "登录失败"; exit 1; }

# G-01 设置项存在且默认关（若被改过先复位，保证后面断言成立）
get "$KH_BASE/admin/settings" > "$TMP/set0.json"
cur=$(python3 -c 'import json;print(str(json.load(open("'$TMP'/set0.json")).get("graph",{}).get("crossSpace")).lower())')
if [ "$cur" = "false" ]; then
  ok "G-01 设置 graph.crossSpace 存在且默认 false"
else
  patch_graph false >/dev/null
  no "G-01 设置 graph.crossSpace 默认 false" "实际 [$cur]，已复位为 false（请复查是否有人手工开启）"
fi

# G-02 全量重建基线
rb=$(rebuild)
pages=$(printf '%s' "$rb" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["pages"])' 2>/dev/null)
failed=$(printf '%s' "$rb" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["failed"])' 2>/dev/null)
E1=$(rb_edges "$rb")
if [ "${pages:-0}" -gt 0 ] && [ "${failed:-1}" = "0" ] && [ "${E1:-0}" -gt 0 ]; then
  ok "G-02 重建 ${pages} 页 / 失败 ${failed} / ${E1} 条边"
else
  no "G-02 重建成功" "响应 $(printf '%s' "$rb" | cut -c1-200)"
fi

# G-03 页向量与索引版本一致、关键词非空
v=$(q1 "SELECT count(*) FROM page_vectors")
kw0=$(q1 "SELECT count(*) FROM page_vectors WHERE cardinality(keywords)=0")
stale=$(q1 "SELECT count(*) FROM page_vectors pv JOIN pages p ON p.id=pv.page_id WHERE pv.index_version<>p.index_version")
nul=$(q1 "SELECT count(*) FROM page_vectors WHERE embedding IS NULL")
if [ "${v:-0}" -gt 0 ] && [ "$kw0" = "0" ] && [ "$stale" = "0" ] && [ "$nul" = "0" ]; then
  ok "G-03 向量 ${v} 条：关键词齐、版本与页一致、嵌入非空"
else
  no "G-03 向量不变量" "vectors=$v kw0=$kw0 stale=$stale null=$nul"
fi

# G-04 边不变量：无自环 / 不触达软删页 / 无软删页向量 / 默认无跨空间 semantic
self=$(q1 "SELECT count(*) FROM page_edges WHERE src_page_id=dst_page_id")
touch=$(q1 "SELECT count(DISTINCT e.id) FROM page_edges e JOIN pages p ON p.id IN (e.src_page_id,e.dst_page_id) WHERE p.deleted_at IS NOT NULL")
vdel=$(q1 "SELECT count(*) FROM page_vectors pv JOIN pages p ON p.id=pv.page_id WHERE p.deleted_at IS NOT NULL")
cross=$(cross_edges)
sem=$(q1 "SELECT count(*) FROM page_edges WHERE kind='semantic'")
top=$(q1 "SELECT count(*) FROM page_edges WHERE kind='topic'")
sem_bad=$(q1 "SELECT count(*) FROM page_edges WHERE kind='semantic' AND weight<0.8")
top_bad=$(q1 "SELECT count(*) FROM page_edges WHERE kind='topic' AND (weight<0.35 OR jsonb_array_length(evidence->'keywords')<2)")
sem_over=$(q1 "SELECT count(*) FROM (SELECT src_page_id FROM page_edges WHERE kind='semantic' GROUP BY src_page_id HAVING count(*)>6) x")
top_over=$(q1 "SELECT count(*) FROM (SELECT src_page_id FROM page_edges WHERE kind='topic' GROUP BY src_page_id HAVING count(*)>6) x")
if [ "$self" = "0" ] && [ "$touch" = "0" ] && [ "$vdel" = "0" ] && [ "$cross" = "0" ] && [ "${sem:-0}" -gt 0 ] && [ "$sem_bad" = "0" ] && [ "$top_bad" = "0" ] && [ "$sem_over" = "0" ] && [ "$top_over" = "0" ]; then
  ok "G-04 边不变量：semantic≥0.80/Top6，topic≥0.35且≥2共享词/Top6（$sem/$top）"
else
  no "G-04 边不变量" "self=$self touchDeleted=$touch vecDeleted=$vdel cross=$cross sem=$sem topic=$top semBad=$sem_bad topicBad=$top_bad semOver=$sem_over topOver=$top_over"
fi

# G-05 /graph 载荷：端点⊆节点、degree 与边一致、簇覆盖全部节点
get "$KH_BASE/graph?limit=500" > "$TMP/g.json"
g5=$(python3 - "$TMP/g.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
ids={n["id"] for n in d["nodes"]}
bad=sum(1 for e in d["edges"] if e["from"] not in ids or e["to"] not in ids)
pairs=[tuple(sorted((e["from"],e["to"]))) for e in d["edges"]]
dups=len(pairs)-len(set(pairs))
deg={}
for e in d["edges"]:
    deg[e["from"]]=deg.get(e["from"],0)+1; deg[e["to"]]=deg.get(e["to"],0)+1
dbad=sum(1 for n in d["nodes"] if n["degree"]!=deg.get(n["id"],0))
cl={c["id"] for c in d["clusters"]}
cbad=sum(1 for n in d["nodes"] if n["clusterId"] not in cl)
size=sum(c["size"] for c in d["clusters"])
print(f'{len(ids)}|{len(d["edges"])}|{len(cl)}|{bad}|{dbad}|{cbad}|{size}|{str(d["truncated"]).lower()}|{dups}')
PY
)
IFS='|' read -r n5 e5 c5 bad5 dbad5 cbad5 size5 trunc5 dups5 <<< "$g5"
if [ "${n5:-0}" -gt 0 ] && [ "$bad5" = "0" ] && [ "$dbad5" = "0" ] && [ "$cbad5" = "0" ] && [ "$size5" = "$n5" ] && [ "$trunc5" = "false" ] && [ "$dups5" = "0" ]; then
  ok "G-05 /graph 载荷：${n5} 节点 / ${e5} 条无序唯一边 / ${c5} 簇，degree 与簇大小自洽"
else
  no "G-05 /graph 载荷自洽" "nodes=$n5 edges=$e5 clusters=$c5 endpointsOut=$bad5 degreeMismatch=$dbad5 clusterMiss=$cbad5 clusterSize=$size5 truncated=$trunc5 duplicatePairs=$dups5"
fi

# G-06 kinds 先过滤再合并：semantic-only 节点对等于全量边 kinds 中含 semantic 的节点对
get "$KH_BASE/graph?limit=500&kinds=semantic" > "$TMP/gsem.json"
g6=$(python3 - "$TMP/g.json" "$TMP/gsem.json" <<'PY'
import json,sys
a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2]))
pair=lambda e: tuple(sorted((e["from"],e["to"])))
want={pair(e) for e in a["edges"] if "semantic" in e.get("kinds",[e["kind"]])}
got={pair(e) for e in b["edges"]}
kinds={e["kind"] for e in b["edges"]}
print(f'{len(want)}|{len(got)}|{",".join(sorted(kinds))}|{str(want==got).lower()}')
PY
)
IFS='|' read -r want6 got6 kinds6 same6 <<< "$g6"
if [ "$want6" = "$got6" ] && [ "$kinds6" = "semantic" ] && [ "$same6" = "true" ]; then
  ok "G-06 kinds=semantic 过滤：${got6} 个唯一点对，与全量 kinds 集合一致"
else
  no "G-06 kinds=semantic 过滤" "allSemanticPairs=$want6 filtered=$got6 类型=[$kinds6] same=$same6"
fi

# G-07 spaceIds 过滤：节点全在该空间、规模不大于全量；未知空间返回空
sid5=$(python3 -c 'import json;print(json.load(open("'$TMP'/g.json"))["nodes"][0]["spaceId"])')
get "$KH_BASE/graph?limit=500&spaceIds=$sid5" > "$TMP/gsp.json"
get "$KH_BASE/graph?limit=500&spaceIds=00000000-0000-0000-0000-000000000000" > "$TMP/gsp0.json"
g7=$(python3 - "$TMP/g.json" "$TMP/gsp.json" "$TMP/gsp0.json" <<'PY'
import json,sys
a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); z=json.load(open(sys.argv[3]))
sid=a["nodes"][0]["spaceId"]
mixed=sum(1 for n in b["nodes"] if n["spaceId"]!=sid)
print(f'{len(b["nodes"])}|{len(a["nodes"])}|{mixed}|{len(z["nodes"])}')
PY
)
IFS='|' read -r n7 na7 mixed7 nz7 <<< "$g7"
if [ "${n7:-0}" -gt 0 ] && [ "$n7" -le "$na7" ] && [ "$mixed7" = "0" ] && [ "$nz7" = "0" ]; then
  ok "G-07 spaceIds 过滤：单空间 ${n7} 节点（全量 ${na7}），未知空间为空"
else
  no "G-07 spaceIds 过滤" "scoped=$n7 all=$na7 mixed=$mixed7 unknownSpaceNodes=$nz7"
fi

# G-08 入参校验
c0=$(code "$KH_BASE/graph?limit=0")
c10=$(code "$KH_BASE/graph?limit=10")
c501=$(code "$KH_BASE/graph?limit=501")
c500=$(code "$KH_BASE/graph?limit=500")
pid5=$(python3 -c 'import json;d=json.load(open("'$TMP'/g.json"));print(max(d["nodes"], key=lambda n:n["degree"])["id"])')
r0=$(code "$KH_BASE/pages/$pid5/related?limit=0")
r404=$(code "$KH_BASE/pages/00000000-0000-0000-0000-000000000000/related")
if [ "$c0" = "400" ] && [ "$c10" = "400" ] && [ "$c501" = "400" ] && [ "$c500" = "200" ] && [ "$r0" = "400" ] && [ "$r404" = "404" ]; then
  ok "G-08 入参校验：limit 0/10/501→400、500→200；related limit=0→400、未知页→404"
else
  no "G-08 入参校验" "graph limit 0/10/501/500=$c0/$c10/$c501/$c500 related limit0=$r0 未知页=$r404"
fi

# G-09 related：最高度页 top5 按 引用>相似>主题 排序、字段齐全；limit=3 生效
get "$KH_BASE/pages/$pid5/related?limit=5" > "$TMP/rel.json"
get "$KH_BASE/pages/$pid5/related?limit=3" > "$TMP/rel3.json"
g9=$(python3 - "$TMP/rel.json" "$TMP/rel3.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); d3=json.load(open(sys.argv[2]))
rank={"link":0,"semantic":1,"topic":2}
items=d.get("items",[])
seq=[min(rank[k] for k in it["kinds"]) for it in items]
sorted_ok=all(a<=b for a,b in zip(seq,seq[1:]))
fields=all(it.get("title") and it.get("spaceId") and it.get("spaceName") and 0<it.get("weight",0)<=1 for it in items)
print(f'{len(items)}|{len(d3.get("items",[]))}|{str(sorted_ok).lower()}|{str(fields).lower()}')
PY
)
IFS='|' read -r n9 n3 sorted9 fields9 <<< "$g9"
if [ "${n9:-0}" -gt 0 ] && [ "${n9:-0}" -le 5 ] && [ "$n3" -le 3 ] && [ "$sorted9" = "true" ] && [ "$fields9" = "true" ]; then
  ok "G-09 related：${n9} 条排序正确（limit=3 → ${n3}），字段齐全"
else
  no "G-09 related 排序/字段" "n=$n9 n3=$n3 sorted=$sorted9 fields=$fields9"
fi

# G-13 全量重建必须清除旧阈值残留，而不是只覆盖出边
pair13=$(q1 "SELECT src_page_id||'|'||dst_page_id FROM page_edges WHERE kind='semantic' ORDER BY computed_at LIMIT 1")
if [ -z "$pair13" ]; then
  pair13=$(q1 "SELECT a.page_id||'|'||b.page_id FROM page_vectors a CROSS JOIN page_vectors b WHERE a.page_id<b.page_id LIMIT 1")
fi
p13a=${pair13%%|*}; p13b=${pair13#*|}
if [ -n "$p13a" ] && [ -n "$p13b" ]; then
  sq "INSERT INTO page_edges (id,src_page_id,dst_page_id,kind,weight) VALUES (gen_random_uuid(),'$p13a','$p13b','semantic',0.1) ON CONFLICT (src_page_id,dst_page_id,kind) DO UPDATE SET weight=0.1,computed_at=now()" >/dev/null
  rb13=$(rebuild)
  e13=$(rb_edges "$rb13")
  bad13=$(q1 "SELECT count(*) FROM page_edges WHERE kind='semantic' AND weight<0.8")
  if [ "${e13:-x}" = "$E1" ] && [ "$bad13" = "0" ]; then
    ok "G-13 重建清除低阈值残留：回到 ${e13} 条边，semantic<0.80 为 0"
  else
    no "G-13 重建清除旧边" "edges=$e13 baseline=$E1 lowWeight=$bad13"
  fi
else
  no "G-13 重建清除旧边" "没有可用向量页对"
fi

# G-14 单向自动边也必须能从反向 related 读到
pair14=$(q1 "SELECT src_page_id||'|'||dst_page_id FROM page_edges e WHERE kind IN ('semantic','topic') AND NOT EXISTS (SELECT 1 FROM page_edges r WHERE r.src_page_id=e.dst_page_id AND r.dst_page_id=e.src_page_id AND r.kind=e.kind) ORDER BY e.computed_at LIMIT 1")
p14a=${pair14%%|*}; p14b=${pair14#*|}
if [ -n "$p14a" ] && [ -n "$p14b" ]; then
  get "$KH_BASE/pages/$p14b/related?limit=20" > "$TMP/rel14.json"
  found14=$(python3 - "$TMP/rel14.json" "$p14a" <<'PY'
import json,sys
items=json.load(open(sys.argv[1])).get("items",[])
print(str(any(x["pageId"]==sys.argv[2] for x in items)).lower())
PY
)
  if [ "$found14" = "true" ]; then
    ok "G-14 related 双向可见：反向页可读到单向自动边"
  else
    no "G-14 related 双向可见" "src=$p14a dst=$p14b found=$found14"
  fi
else
  no "G-14 related 双向可见" "当前语料没有单向自动边，无法验证"
fi

# G-10 增量双链：唯一标题成边、重复标题跳过，≤80s 由 Worker 索引后写入
target=$(sq "SELECT id||'|'||replace(title,'|',' ')||'|'||space_id FROM pages WHERE deleted_at IS NULL AND title IN (SELECT title FROM pages WHERE deleted_at IS NULL GROUP BY title HAVING count(*)=1) ORDER BY updated_at DESC LIMIT 1")
t_id=${target%%|*}; rest=${target#*|}; t_title=${rest%%|*}; t_space=${rest##*|}
amb=$(q1 "SELECT title FROM pages WHERE deleted_at IS NULL GROUP BY title HAVING count(*)>1 ORDER BY count(*) DESC LIMIT 1")
if [ -z "$amb" ] && [ -n "$t_space" ]; then
  RUN=$(date +%s)
  amb="图谱歧义探针 $RUN"
  for _ in 1 2; do
    fixture=$(curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" \
      -d "$(python3 -c 'import json,sys;print(json.dumps({"spaceId":sys.argv[1],"title":sys.argv[2],"content":{"markdown":"# 歧义夹具\n"}}))' "$t_space" "$amb")" \
      "$KH_BASE/pages")
    fixture_id=$(printf '%s' "$fixture" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
    [ -n "$fixture_id" ] && AMB_IDS="$AMB_IDS $fixture_id"
  done
fi
if [ -z "$t_id" ] || [ -z "$amb" ]; then
  no "G-10 增量双链" "取不到唯一标题目标或重复标题夹具（target=$t_id amb=$amb）"
else
  title="图谱双链探针 $(date +%s)"
  body=$(python3 -c 'import json,sys;print(json.dumps({"spaceId":sys.argv[1],"title":sys.argv[2],"content":{"markdown":"# 探针\n\n参见 [["+sys.argv[3]+"]]；歧义 [["+sys.argv[4]+"]]。\n"}}))' "$t_space" "$title" "$t_title" "$amb")
  resp=$(curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" -d "$body" "$KH_BASE/pages")
  PROBE_PAGE=$(printf '%s' "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
  found=0
  for _ in $(seq 1 40); do
    n=$(get "$KH_BASE/pages/$PROBE_PAGE/related?limit=10" | python3 -c 'import json,sys;print(sum(1 for x in json.load(sys.stdin).get("items",[]) if "link" in x["kinds"]))' 2>/dev/null)
    if [ "${n:-0}" -gt 0 ]; then found=1; break; fi
    sleep 2
  done
  evid=$(sq "SELECT evidence->>'title' FROM page_edges WHERE src_page_id='$PROBE_PAGE' AND kind='link'")
  has_t=$(printf '%s\n' "$evid" | grep -Fxc -- "$t_title")
  has_a=$(printf '%s\n' "$evid" | grep -Fxc -- "$amb")
  if [ -n "$PROBE_PAGE" ] && [ "$found" = "1" ] && [ "$has_t" = "1" ] && [ "$has_a" = "0" ]; then
    ok "G-10 增量双链：40s 内成边，唯一标题 1 条、重复标题 ${has_a} 条（歧义跳过）"
  else
    no "G-10 增量双链" "page=$PROBE_PAGE found=$found unique=$has_t ambiguous=$has_a"
  fi
fi

# G-11 软删清理 + 重建幂等：删探针页后重建回到基线
if [ -n "$PROBE_PAGE" ]; then
  dc=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" "$KH_BASE/pages/$PROBE_PAGE")
  rb2=$(rebuild)
  E2=$(rb_edges "$rb2")
  touch2=$(q1 "SELECT count(DISTINCT e.id) FROM page_edges e JOIN pages p ON p.id IN (e.src_page_id,e.dst_page_id) WHERE p.deleted_at IS NOT NULL")
  vdel2=$(q1 "SELECT count(*) FROM page_vectors pv JOIN pages p ON p.id=pv.page_id WHERE p.deleted_at IS NOT NULL")
  if [ "$dc" = "200" ] && [ "${E2:-x}" = "$E1" ] && [ "$touch2" = "0" ] && [ "$vdel2" = "0" ]; then
    ok "G-11 软删清理+幂等：删除 ${dc}，重建回到 ${E1} 条边、软删残留 0"
  else
    no "G-11 软删清理+幂等" "delete=$dc edges=$E2 baseline=$E1 touchDeleted=$touch2 vecDeleted=$vdel2"
  fi
  sq "DELETE FROM pages WHERE id='$PROBE_PAGE'" >/dev/null
  PROBE_PAGE=""
else
  no "G-11 软删清理+幂等" "G-10 未建出探针页，跳过"
fi

# G-12 跨空间开关：开→跨空间边>0；关→归零且总量回基线。
# 必须自建临时空间：库里本来就有多空间时，语料没有跨空间双链，开关开不开都是 0 条——
# 早先用 `-lt 2` 只在单空间库跑，语料变成 43 空间后这条断言直接失去意义（见 2026-11-27 开发记录）。
XS_ID=""
space_n=$(q1 "SELECT count(DISTINCT space_id) FROM pages WHERE deleted_at IS NULL")
if [ -n "${t_title:-}" ]; then
  RUN=$(date +%s)
  XS=$(curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" \
    -d "{\"name\":\"GS $RUN\"}" "$KH_BASE/spaces")
  XS_ID=$(printf '%s' "$XS" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
  if [ -n "$XS_ID" ]; then
    xb=$(python3 -c 'import json,sys;print(json.dumps({"spaceId":sys.argv[1],"title":"图谱跨空间探针 "+sys.argv[2],"content":{"markdown":"# 跨空间\n\n参见 [["+sys.argv[3]+"]]。\n"}}))' "$XS_ID" "$RUN" "$t_title")
    XP=$(curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" -d "$xb" "$KH_BASE/pages")
    XP_ID=$(printf '%s' "$XP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
    for _ in $(seq 1 40); do
      [ "$(q1 "SELECT count(*) FROM page_vectors WHERE page_id='$XP_ID'")" = "1" ] && break
      sleep 2
    done
  fi
fi
p1=$(patch_graph true)
cur1=$(get "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(str(json.load(sys.stdin)["graph"]["crossSpace"]).lower())')
rb3=$(rebuild)
cross_on=$(cross_edges)
E3=$(rb_edges "$rb3")
p0=$(patch_graph false)
rb4=$(rebuild)
cross_off=$(cross_edges)
E4=$(rb_edges "$rb4")
if [ "$p1" = "200" ] && [ "$cur1" = "true" ] && [ "${cross_on:-0}" -gt 0 ] && [ "${E3:-0}" -gt "${E1:-0}" ] && [ "$p0" = "200" ] && [ "${cross_off:-x}" = "0" ] && [ "${E4:-x}" = "$E1" ]; then
  ok "G-12 跨空间开关：开→${cross_on} 条跨空间边（${E3}）/ 关→归零（${E4}，基线 ${E1}）"
else
  no "G-12 跨空间开关" "patch=$p1/$p0 get=$cur1 crossOn=$cross_on E3=$E3 crossOff=$cross_off E4=$E4 baseline=$E1"
fi
if [ -n "$XS_ID" ]; then sq "DELETE FROM spaces WHERE id='$XS_ID'" >/dev/null; fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]