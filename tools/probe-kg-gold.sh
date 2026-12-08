#!/usr/bin/env bash
# K2 金样例探针（口径来自 知识图谱重构提案.md §10 的 KG-A01 / KG-A05）：
#   KG-A01 不提前定级——文档层自动边一律 candidate，全库零定级行，且 /graph 把 tier/via 透出来。
#   KG-A05 页对代表行——同页对多种 kind 只回一条边，定级行代表该页对；重建不冲掉定级行；两次取数字节一致。
# 探针会改动现网一条真实边（改前先记账，退出时复原）并重建金样例空间的文档层边。
# 运行（WSL 内，API 需是 K2 构建）：
#   wsl.exe -d ubuntu-fpga -- bash -lc 'bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-kg-gold.sh'
set -u
cd "$(dirname "$0")" || exit 1
export KH_BASE="${KH_BASE:-http://127.0.0.1:4000/api/v1}"
source ./probe-lib.sh

TMP=$(mktemp -d)
README="${KH_KG_README:-01a1fde1-b46a-769e-9cd9-6d69969f697a}"
GOLD="${KH_KG_GOLD_SPACE:-01a1fd42-0644-729c-8214-0c413e4ceea7}"
TAG="金样例探针话题"
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s  %s\n' "$1" "$2"; fail=$((fail + 1)); }
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>/dev/null | tr -d '\r'; }
get() { curl -sS -b "$KH_JAR" "$1"; }

probe_login || { no "KG-00 登录" "无 kh_csrf，HTTP 断言全部失去意义"; printf '\nK2 金样例探针：PASS=%s FAIL=%s\n' "$pass" "$fail"; exit 1; }

# ---- 夹具账本：改动前先记下原值，退出时一律复原 ----
MUT=$(sq "SELECT id||'|'||tier||'|'||array_to_string(via,',')||'|'||dst_page_id FROM page_edges
          WHERE src_page_id='$README'::uuid AND kind='semantic' ORDER BY weight DESC, id LIMIT 1")
MUT_EDGE=$(printf '%s' "$MUT" | cut -d'|' -f1)
MUT_TIER=$(printf '%s' "$MUT" | cut -d'|' -f2)
MUT_VIA=$(printf '%s' "$MUT" | cut -d'|' -f3)
MUT_PEER=$(printf '%s' "$MUT" | cut -d'|' -f4)
FIX_EDGE=$(sq "SELECT gen_random_uuid()")
# 基线排除夹具行本身，免得把探针自己的改动算成残留；重建带来的候选边漂移另用总数变化单独披露
BASE_DIST=$(sq "SELECT coalesce(string_agg(kind||'/'||tier||':'||n, ',' ORDER BY kind, tier),'空') FROM (SELECT kind,tier,count(*) n FROM page_edges WHERE id NOT IN ('$MUT_EDGE','$FIX_EDGE') GROUP BY 1,2) t")
BASE_TOTAL=$(sq "SELECT count(*) FROM page_edges WHERE id NOT IN ('$MUT_EDGE','$FIX_EDGE')")
[ -n "$MUT_EDGE" ] && [ -n "$MUT_PEER" ] || { no "KG-00b 夹具页对" "README 无 semantic 边，KG-A05 无从验证"; printf '\nK2 金样例探针：PASS=%s FAIL=%s\n' "$pass" "$fail"; exit 1; }

cleanup() {
  sq "DELETE FROM page_edges WHERE id='$FIX_EDGE'" >/dev/null
  sq "UPDATE page_edges SET tier='$MUT_TIER', via=string_to_array('$MUT_VIA',',') WHERE id='$MUT_EDGE'" >/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

graph() { get "$KH_BASE/graph?spaceIds=$GOLD&limit=500"; }

printf '== KG-A01 不提前定级（金样例 README，页对 %s…）\n' "${MUT_PEER:0:8}"

R_AUTO=$(sq "SELECT count(*) FROM page_edges WHERE (src_page_id='$README'::uuid OR dst_page_id='$README'::uuid) AND kind IN ('semantic','topic')")
R_PROMO=$(sq "SELECT count(*) FROM page_edges WHERE (src_page_id='$README'::uuid OR dst_page_id='$README'::uuid) AND tier <> 'candidate'")
[ "$R_AUTO" -ge 3 ] \
  && ok "A01-1 README 有 $R_AUTO 条文档层自动边（金样例前提成立）" \
  || no "A01-1 README 自动边样本量" "只有 $R_AUTO 条"
[ "$R_PROMO" = 0 ] \
  && ok "A01-2 README 边无一条定级（K2 文档层不越权判 direct）" \
  || no "A01-2 README 边只 candidate" "定级行=$R_PROMO"

G_PROMO=$(sq "SELECT count(*) FROM page_edges WHERE tier <> 'candidate'")
G_ALL=$(sq "SELECT count(*) FROM page_edges")
[ "$G_PROMO" = 0 ] \
  && ok "A01-3 全库 $G_ALL 条边全部 candidate（K4 之前不该有定级行）" \
  || no "A01-3 全库零定级" "定级行=$G_PROMO"

graph > "$TMP/g1.json"
CHK=$(KH_G="$TMP/g1.json" python3 -c '
import json,os
d=json.load(open(os.environ["KH_G"]))
E={"candidate","direct","cross_level","indirect"}
bad=[e for e in d["edges"] if e.get("tier") not in E or not isinstance(e.get("via"),list)]
print(len(d["edges"]),len(bad))
')
NE=$(printf '%s' "$CHK" | cut -d' ' -f1)
NB=$(printf '%s' "$CHK" | cut -d' ' -f2)
[ "$NE" -gt 0 ] && [ "$NB" = 0 ] \
  && ok "A01-4 /graph 的 $NE 条边都带合法 tier + via 数组" \
  || no "A01-4 边 payload 字段" "边=$NE 缺字段=$NB"

RCHK=$(KH_G="$TMP/g1.json" KH_R="$README" python3 -c '
import json,os
d=json.load(open(os.environ["KH_G"])); r=os.environ["KH_R"]
mine=[e for e in d["edges"] if r in (e["from"],e["to"])]
print(len(mine),sum(1 for e in mine if e["tier"]!="candidate"))
')
RM=$(printf '%s' "$RCHK" | cut -d' ' -f1)
RP=$(printf '%s' "$RCHK" | cut -d' ' -f2)
[ "$RM" -ge 3 ] && [ "$RP" = 0 ] \
  && ok "A01-5 /graph 里 README 的 $RM 条边全 candidate（库层与前端口径一致）" \
  || no "A01-5 前端 README 边口径" "边=$RM 定级=$RP"

printf '== KG-A05 代表行 / 幂等 / 定级行不被文档层冲掉\n'

graph > "$TMP/g2.json"
cmp -s "$TMP/g1.json" "$TMP/g2.json" \
  && ok "A05-1 两次 /graph 字节一致（indirect 只在查询期合成，不落库故无随机性）" \
  || no "A05-1 取数幂等" "两次响应不一致"

PU=$(KH_G="$TMP/g1.json" python3 -c '
import json,os
d=json.load(open(os.environ["KH_G"]))
p=[tuple(sorted((e["from"],e["to"]))) for e in d["edges"]]
print(len(p),len(set(p)))
')
P1=$(printf '%s' "$PU" | cut -d' ' -f1)
P2=$(printf '%s' "$PU" | cut -d' ' -f2)
[ "$P1" = "$P2" ] \
  && ok "A05-2 每页对只出 $P2 条边（多 kind 合并为代表行，kinds 保留全集）" \
  || no "A05-2 页对唯一" "边=$P1 唯一对=$P2"

sq "UPDATE page_edges SET tier='direct', via=ARRAY['$TAG'] WHERE id='$MUT_EDGE'" >/dev/null
graph > "$TMP/g3.json"
PROMO=$(KH_G="$TMP/g1.json" KH_G3="$TMP/g3.json" KH_R="$README" KH_P="$MUT_PEER" python3 -c '
import json,os
def find(f):
    d=json.load(open(f)); r=os.environ["KH_R"]; p=os.environ["KH_P"]
    return next((e for e in d["edges"] if {e["from"],e["to"]}=={r,p}), None)
a,b=find(os.environ["KH_G"]),find(os.environ["KH_G3"])
print(0 if b is None else 1, b and b["tier"], (b or {}).get("via"), len((a or {}).get("kinds",[])), len((b or {}).get("kinds",[])))
')
HAS=$(printf '%s' "$PROMO" | cut -d' ' -f1)
TIER=$(printf '%s' "$PROMO" | cut -d' ' -f2)
VIA=$(printf '%s' "$PROMO" | cut -d' ' -f3)
K0=$(printf '%s' "$PROMO" | cut -d' ' -f4)
[ "$HAS" = 1 ] && [ "$TIER" = "direct" ] && [ "$VIA" = "['$TAG']" ] \
  && ok "A05-3 人工定级该页对后 /graph 代表行变成 direct + via 命中（改前 kinds=$K0 行）" \
  || no "A05-3 定级行代表页对" "在图=$HAS tier=$TIER via=$VIA"

sq "INSERT INTO page_edges (id, src_page_id, dst_page_id, kind, weight, tier, evidence)
    VALUES ('$FIX_EDGE','$README','$MUT_PEER','topic',0.5,'candidate','{\"probe\": \"kg-gold\"}')" >/dev/null
graph > "$TMP/g4.json"
MIX=$(KH_G="$TMP/g4.json" KH_R="$README" KH_P="$MUT_PEER" KH_T="$TAG" python3 -c '
import json,os
d=json.load(open(os.environ["KH_G"])); r=os.environ["KH_R"]; p=os.environ["KH_P"]
e=next((x for x in d["edges"] if {x["from"],x["to"]}=={r,p}), None)
print(e and e["tier"], e and os.environ["KH_T"] in e["via"], ",".join(sorted(e["kinds"])) if e else "-")
')
MT=$(printf '%s' "$MIX" | cut -d' ' -f1)
MV=$(printf '%s' "$MIX" | cut -d' ' -f2)
MK=$(printf '%s' "$MIX" | cut -d' ' -f3)
{ [ "$MT" = "direct" ] && [ "$MV" = "True" ] && [ "$MK" = "semantic,topic" ]; } \
  && ok "A05-4 同页对叠加 candidate topic 边后，代表行仍是 direct，kinds 汇总为 $MK" \
  || no "A05-4 定级优先于 kind 顺序" "tier=$MT via=$MV kinds=$MK"

BEFORE_TS=$(sq "SELECT to_char(computed_at,'YYYY-MM-DD HH24:MI:SS') FROM page_edges WHERE id='$MUT_EDGE'")
BEFORE_EPOCH=$(sq "SELECT extract(epoch from computed_at)::bigint FROM page_edges WHERE id='$MUT_EDGE'")
RB=$(curl -sS -X POST -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H "content-type: application/json" \
     -d "{\"spaceId\":\"$GOLD\"}" "$KH_BASE/admin/graph/rebuild")
RB_EDGES=$(printf '%s' "$RB" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("edges","-"))' 2>/dev/null)
AFTER=$(sq "SELECT tier||'|'||array_to_string(via,',')||'|'||extract(epoch from computed_at)::bigint||'|'||to_char(computed_at,'YYYY-MM-DD HH24:MI:SS') FROM page_edges WHERE id='$MUT_EDGE'")
A_TIER=$(printf '%s' "$AFTER" | cut -d'|' -f1)
A_VIA=$(printf '%s' "$AFTER" | cut -d'|' -f2)
A_EPOCH=$(printf '%s' "$AFTER" | cut -d'|' -f3)
A_TS=$(printf '%s' "$AFTER" | cut -d'|' -f4)
[ "$A_TIER" = "direct" ] && [ "$A_VIA" = "$TAG" ] \
  && ok "A05-5 空间重建（服务端回显全库 $RB_EDGES 条边）后定级行未被冲掉（candidate 夹具 topic 边 $FIX_EDGE 已回收：$(sq "SELECT count(*) FROM page_edges WHERE id='$FIX_EDGE'") 行）" \
  || no "A05-5 重建不降级定级行" "tier=$A_TIER via=$A_VIA"
[ "${A_EPOCH:-0}" -gt "${BEFORE_EPOCH:-0}" ] \
  && ok "A05-6 定级行 computed_at 由 $BEFORE_TS 前进到 $A_TS（文档层刷新权重、不动定级）" \
  || no "A05-6 权重随重建刷新" "改前=$BEFORE_TS($BEFORE_EPOCH) 改后=$A_TS($A_EPOCH)"
STILL=$(sq "SELECT count(*) FROM page_edges WHERE tier <> 'candidate'")
[ "$STILL" = 1 ] \
  && ok "A05-7 重建后全库定级行仍只有手工那条（重算不会自行定级）" \
  || no "A05-7 重建后定级行数" "定级行=$STILL"

sq "DELETE FROM page_edges WHERE id='$FIX_EDGE'" >/dev/null
sq "UPDATE page_edges SET tier='$MUT_TIER', via=string_to_array('$MUT_VIA',',') WHERE id='$MUT_EDGE'" >/dev/null
AFTER_PROMO=$(sq "SELECT count(*) FROM page_edges WHERE tier <> 'candidate'")
AFTER_TOTAL=$(sq "SELECT count(*) FROM page_edges WHERE id NOT IN ('$MUT_EDGE','$FIX_EDGE')")
AFTER_DIST=$(sq "SELECT coalesce(string_agg(kind||'/'||tier||':'||n, ',' ORDER BY kind, tier),'空') FROM (SELECT kind,tier,count(*) n FROM page_edges WHERE id NOT IN ('$MUT_EDGE','$FIX_EDGE') GROUP BY 1,2) t")
{ [ "$AFTER_PROMO" = 0 ] && [ "$AFTER_DIST" = "$BASE_DIST" ]; } \
  && ok "A05-8 夹具清零：定级残留 0，非夹具边分布回到基线 $AFTER_DIST（全库 $BASE_TOTAL→$AFTER_TOTAL）" \
  || no "A05-8 零残留" "定级残留=$AFTER_PROMO 基线=$BASE_DIST 现在=$AFTER_DIST 总数=$BASE_TOTAL→$AFTER_TOTAL"

# 复原定级后 tier 会跟着变，故 A05-9 比"与定级无关"的稳定部分：页对 + kind + 权重
edgekey() {
  KH_G="$1" python3 -c '
import json,os
d=json.load(open(os.environ["KH_G"]))
print("|".join("-".join(sorted([e["from"],e["to"]]))+":"+e["kind"]+":"+str(e["weight"]) for e in d["edges"]))
'
}
K1=$(edgekey "$TMP/g1.json")
graph > "$TMP/g5.json"
K5=$(edgekey "$TMP/g5.json")
[ -n "$K1" ] && [ "$K1" = "$K5" ] \
  && ok "A05-9 复原并重建后 /graph 的页对/kind/权重与探针首次取数完全一致（$(printf '%s\n' "$K5" | tr '|' '\n' | wc -l) 条边）" \
  || no "A05-9 复原后拓扑一致" "g1 与 g5 的页对/kind/权重集合不同"

printf '\nK2 金样例探针：PASS=%s FAIL=%s\n' "$pass" "$fail"
[ "$fail" = 0 ]
