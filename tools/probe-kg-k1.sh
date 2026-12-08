#!/usr/bin/env bash
# K1 话题层迁移的现网探针：新列/新表在不在、既有边是否只回填 candidate、约束是否真拦、
# 页级 CASCADE 与边级 support_docs 谓词是否可用、旧图链路是否零变化。
# 所有写动作都在一个显式 BEGIN … ROLLBACK 的事务里（K1-14 复核跑完 kg_* 仍 0 行）。
# 运行（WSL 内，迁移已 deploy）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-kg-k1.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
export KH_BASE="${KH_BASE:-http://127.0.0.1:4000/api/v1}"
source ./probe-lib.sh
MIG="20261127090000_kg_topic_layer"
SPACE="${KH_KG_K1_SPACE:-01a1fd42-0644-729c-8214-0c413e4ceea7}"
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s  %s\n' "$1" "$2"; fail=$((fail + 1)); }
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>/dev/null | tr -d '\r'; }
probe_login || { no "K1-00 登录" "无 kh_csrf，HTTP 断言全部失去意义"; printf '\nK1 探针：PASS=%s FAIL=%s\n' "$pass" "$fail"; exit 1; }

SP=$(sq "SELECT gen_random_uuid()")
PG=$(sq "SELECT gen_random_uuid()")
P2=$(sq "SELECT gen_random_uuid()")
T1=$(sq "SELECT gen_random_uuid()")
T2=$(sq "SELECT gen_random_uuid()")
T3=$(sq "SELECT gen_random_uuid()")
PE=$(sq "SELECT gen_random_uuid()")
BEFORE_PE=$(sq "SELECT count(*) FROM page_edges")
printf '== 结构层（夹具 uuid 全部随事务回滚：space=%s page=%s）\n' "${SP:0:8}" "${PG:0:8}"

[ "$(sq "SELECT count(*) FROM _prisma_migrations WHERE migration_name = '$MIG' AND finished_at IS NOT NULL")" = 1 ] \
  && ok "K1-01 迁移已登记完成（$MIG）" || no "K1-01 迁移已登记完成" "未找到已完成的 $MIG"

COLS=$(sq "SELECT count(*) FROM information_schema.columns WHERE table_name='page_edges' AND column_name IN ('tier','via')")
CK=$(sq "SELECT count(*) FROM pg_constraint WHERE conname='page_edges_tier_check'")
[ "$COLS" = 2 ] && [ "$CK" = 1 ] && ok "K1-02 page_edges 有 tier/via 列 + tier CHECK" || no "K1-02 tier/via 列与 CHECK" "列=$COLS CHECK=$CK"

BADTIER=$(sq "SELECT count(*) FROM page_edges WHERE tier <> 'candidate' OR via <> '{}'::text[]")
[ "$BADTIER" = 0 ] && ok "K1-03 既有 $BEFORE_PE 行全为 candidate 且 via 空（K1 不提前定级）" || no "K1-03 既有行只回填 candidate" "异常行=$BADTIER"

TBLS=$(sq "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('kg_topics','kg_topic_docs','kg_topic_edges','kg_topic_dirty_pages')")
PKEYS=$(sq "SELECT count(*) FROM information_schema.table_constraints WHERE constraint_name IN ('kg_topics_pkey','kg_topic_docs_pkey','kg_topic_edges_pkey','kg_topic_dirty_pages_pkey')")
[ "$TBLS" = 4 ] && [ "$PKEYS" = 4 ] && ok "K1-04 四张 kg_* 表建成且主键齐（表 $TBLS / 主键 $PKEYS）" || no "K1-04 四张 kg_* 表" "表=$TBLS 主键=$PKEYS"

GINS=$(sq "SELECT count(*) FROM pg_indexes WHERE (tablename='kg_topic_edges' AND indexname='kg_topic_edges_support_idx') OR (tablename='kg_topic_docs' AND indexname='kg_topic_docs_chunks_idx')")
TIDX=$(sq "SELECT count(*) FROM pg_indexes WHERE tablename='page_edges' AND indexname='page_edges_tier_idx'")
UQ=$(sq "SELECT count(*) FROM pg_indexes WHERE indexname='kg_topics_unique_active_idx' AND indexdef ILIKE '%WHERE%'")
[ "$GINS" = 2 ] && [ "$TIDX" = 1 ] && [ "$UQ" = 1 ] && ok "K1-05 两张 GIN（support_docs/chunk_ids）+ tier 索引 + active 部分唯一索引" || no "K1-05 索引" "GIN=$GINS tier_idx=$TIDX 部分唯一=$UQ"

DPCOLS=$(sq "SELECT count(*) FROM information_schema.columns WHERE table_name='kg_topic_dirty_pages' AND column_name IN ('page_id','space_id','page_revision','index_version','content_hash','reason','dirty_at','attempts','next_attempt_at')")
FKC=$(sq "SELECT count(*) FROM pg_constraint WHERE contype='f' AND conrelid IN ('kg_topics'::regclass,'kg_topic_docs'::regclass,'kg_topic_edges'::regclass,'kg_topic_dirty_pages'::regclass)")
FKCASCADE=$(sq "SELECT count(*) FROM pg_constraint WHERE contype='f' AND confdeltype='c' AND conrelid IN ('kg_topics'::regclass,'kg_topic_docs'::regclass,'kg_topic_edges'::regclass,'kg_topic_dirty_pages'::regclass)")
[ "$DPCOLS" = 9 ] && [ "$FKC" = 9 ] && [ "$FKCASCADE" = 8 ] && ok "K1-06 脏页表与 knowledge_dirty_pages 同构（9 列）+ 9 条外键（8 CASCADE、1 SET NULL 留给 merged_into）" || no "K1-06 脏页列/外键" "列=$DPCOLS 外键=$FKC CASCADE=$FKCASCADE"

# ---- 事务内断言：逐条 RAISE NOTICE，末尾统一 ROLLBACK ----
cat > /tmp/kg-k1-asserts.sql <<'SQL'
BEGIN;
INSERT INTO spaces (id, name, slug, owner_id)
  VALUES ('@SP@'::uuid, 'K1 探针空间', 'k1probe@SP@', (SELECT id FROM users ORDER BY created_at LIMIT 1));
INSERT INTO pages (id, space_id, type, title, created_by, updated_by)
  VALUES ('@PG@'::uuid, '@SP@'::uuid, 'note', 'K1 探针页 A',
          (SELECT id FROM users ORDER BY created_at LIMIT 1), (SELECT id FROM users ORDER BY created_at LIMIT 1)),
         ('@P2@'::uuid, '@SP@'::uuid, 'note', 'K1 探针页 B',
          (SELECT id FROM users ORDER BY created_at LIMIT 1), (SELECT id FROM users ORDER BY created_at LIMIT 1));
INSERT INTO kg_topics (id, space_id, name, normalized_name, level, doc_count)
  VALUES ('@T1@'::uuid, '@SP@'::uuid, '无人机', '无人机', '方案', 2),
         ('@T2@'::uuid, '@SP@'::uuid, '多光谱相机', '多光谱相机', '器件', 1);
INSERT INTO kg_topic_docs (topic_id, page_id, core, mentions, chunk_ids)
  VALUES ('@T1@'::uuid, '@PG@'::uuid, true, 3, ARRAY[]::uuid[]);
INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight, via, support_docs)
  VALUES ('@PE@'::uuid, '@SP@'::uuid, '@T1@'::uuid, '@T2@'::uuid, 'cooccur', 2,
          ARRAY['无人机'], ARRAY['@PG@'::uuid, '@P2@'::uuid]);
INSERT INTO page_edges (id, src_page_id, dst_page_id, kind, weight, tier)
  VALUES ('@PE@'::uuid, '@PG@'::uuid, '@P2@'::uuid, 'semantic', 0.9, 'candidate');

DO $do$
DECLARE hit int; n int;
BEGIN
  -- K1-07 退役/展示期之外的非法 tier 必须被 CHECK 拦住
  hit := 0;
  BEGIN
    UPDATE page_edges SET tier = 'bogus' WHERE id = '@PE@'::uuid;
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-07 非法 tier 未被拦住'; END IF;
  RAISE NOTICE 'PASS K1-07 非法 tier 被 CHECK 拒绝';

  -- K1-08 话题层三条 CHECK
  hit := 0;
  BEGIN
    INSERT INTO kg_topics (id, space_id, name, normalized_name, level)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '越界层级', '越界层级', 'L9');
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-08a 非法 level 未被拦住'; END IF;
  hit := 0;
  BEGIN
    INSERT INTO kg_topics (id, space_id, name, normalized_name, level, status)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '无目标已合并', '无目标已合并', '方案', 'merged');
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-08b status=merged 缺 merged_into 未被拦住'; END IF;
  hit := 0;
  BEGIN
    INSERT INTO kg_topics (id, space_id, name, normalized_name, level, merged_into)
      VALUES ('@T3@'::uuid, '@SP@'::uuid, '合并候选', '合并候选', '参数', '@T3@'::uuid);
  EXCEPTION WHEN check_violation OR unique_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-08c 自指 merged_into 未被拦住'; END IF;
  RAISE NOTICE 'PASS K1-08 非法 level / merged 缺目标 / 自指合并均被拒';

  -- K1-09 话题边三条 CHECK（kind 枚举、自环、负权）
  hit := 0;
  BEGIN
    INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '@T1@'::uuid, '@T2@'::uuid, 'cooccurs', 1);
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-09a 非法边 kind 未被拦住'; END IF;
  hit := 0;
  BEGIN
    INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '@T1@'::uuid, '@T1@'::uuid, 'cooccur', 1);
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-09b 话题自环未被拦住'; END IF;
  hit := 0;
  BEGIN
    INSERT INTO kg_topic_edges (id, space_id, src_topic_id, dst_topic_id, kind, weight)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '@T1@'::uuid, '@T2@'::uuid, 'link', -1);
  EXCEPTION WHEN check_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-09c 负权边未被拦住'; END IF;
  RAISE NOTICE 'PASS K1-09 非法边 kind / 自环 / 负权均被拒';

  -- K1-10 active 同名同层级唯一；merged 行不占位（unmerge 余地）
  hit := 0;
  BEGIN
    INSERT INTO kg_topics (id, space_id, name, normalized_name, level)
      VALUES (gen_random_uuid(), '@SP@'::uuid, '无人机', '无人机', '方案');
  EXCEPTION WHEN unique_violation THEN hit := 1;
  END;
  IF hit = 0 THEN RAISE EXCEPTION 'K1-10a active 重复话题未被唯一索引拦住'; END IF;
  INSERT INTO kg_topics (id, space_id, name, normalized_name, level, status, merged_into)
    VALUES (gen_random_uuid(), '@SP@'::uuid, '无人机', '无人机', '方案', 'merged', '@T1@'::uuid);
  RAISE NOTICE 'PASS K1-10 active 同名唯一被拒 / merged 同名可并存（unmerge 有据可回）';

  -- K1-11 边级 ACL 谓词：support_docs 命中可见页才放行
  n := 0;
  SELECT count(*) INTO n FROM kg_topic_edges e
   WHERE e.space_id = '@SP@'::uuid
     AND EXISTS (SELECT 1 FROM unnest(e.support_docs) d WHERE d = '@PG@'::uuid);
  IF n <> 1 THEN RAISE EXCEPTION 'K1-11a 可见页支撑的边没被谓词命中（实测 %）', n; END IF;
  n := 0;
  SELECT count(*) INTO n FROM kg_topic_edges e
   WHERE e.space_id = '@SP@'::uuid
     AND EXISTS (SELECT 1 FROM unnest(e.support_docs) d WHERE d = gen_random_uuid());
  IF n <> 0 THEN RAISE EXCEPTION 'K1-11b 不可见支撑文档仍命中（实测 %）', n; END IF;
  RAISE NOTICE 'PASS K1-11 support_docs 边级谓词命中/不命中都对';

  -- K1-12 chunk_ids 数组可判定（可复算指针）
  n := 0;
  SELECT count(*) INTO n FROM kg_topic_docs WHERE topic_id = '@T1@'::uuid AND chunk_ids @> ARRAY[]::uuid[];
  IF n <> 1 THEN RAISE EXCEPTION 'K1-12 chunk_ids 数组查询不可用（实测 %）', n; END IF;
  RAISE NOTICE 'PASS K1-12 chunk_ids 数组谓词可用';
END
$do$;

-- K1-13 页硬删 CASCADE：话题↔文档与文档边一起走，不留悬空
DELETE FROM pages WHERE id = '@PG@'::uuid;
DO $do$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM kg_topic_docs WHERE page_id = '@PG@'::uuid;
  IF n <> 0 THEN RAISE EXCEPTION 'K1-13a 删页后 kg_topic_docs 仍留 % 行（缺 CASCADE）', n; END IF;
  SELECT count(*) INTO n FROM page_edges WHERE src_page_id = '@PG@'::uuid OR dst_page_id = '@PG@'::uuid;
  IF n <> 0 THEN RAISE EXCEPTION 'K1-13b 删页后 page_edges 仍留 % 行', n; END IF;
  RAISE NOTICE 'PASS K1-13 删页后 kg_topic_docs 与 page_edges 级联清干净';
END
$do$;
ROLLBACK;
SQL

for id in SP PG P2 T1 T2 T3 PE; do
  val=$(eval echo "\$$id")
  sed -i "s/@$id@/$val/g" /tmp/kg-k1-asserts.sql
done

if docker exec -i kh-pg psql -q -v ON_ERROR_STOP=1 -U kh -d kh -f - < /tmp/kg-k1-asserts.sql > /tmp/kg-k1-out.txt 2>&1; then
  for want in "K1-07" "K1-08" "K1-09" "K1-10" "K1-11" "K1-12" "K1-13"; do
    grep -q "PASS $want" /tmp/kg-k1-out.txt && ok "$want 事务内断言通过（已回滚）" || no "$want 事务内断言" "未见 NOTICE 标记"
  done
else
  no "K1-07…K1-13 事务内断言" "$(grep -a 'ERROR' /tmp/kg-k1-out.txt | head -2 | tr '\n' ' ')"
fi
rm -f /tmp/kg-k1-asserts.sql /tmp/kg-k1-out.txt

# 残留只算夹具自己：K3 之后话题层是活的，全库 kg_* 有真实语料（现网 28 话题/20 边），按全表计数必然假红。
# docs 不单独按页归属数：kg_topic_docs.topic_id/page_id 两条外键都是 ON DELETE CASCADE，
# 指针能存活意味着它的 topic 还在 ⇒ 已由 space_id = $SP 那一项计入，不会漏。
LEFT=$(sq "SELECT (SELECT count(*) FROM kg_topics WHERE space_id = '$SP'::uuid) + (SELECT count(*) FROM kg_topic_edges WHERE space_id = '$SP'::uuid) + (SELECT count(*) FROM kg_topic_dirty_pages WHERE space_id = '$SP'::uuid) + (SELECT count(*) FROM kg_topic_docs d WHERE d.topic_id IN (SELECT id FROM kg_topics WHERE space_id = '$SP'::uuid)) + (SELECT count(*) FROM spaces WHERE id = '$SP'::uuid)")
AFTER_PE=$(sq "SELECT count(*) FROM page_edges")
[ "$LEFT" = 0 ] && [ "$AFTER_PE" = "$BEFORE_PE" ] && ok "K1-14 夹具零残留（本探针 kg_* 与夹具空间均 0 行，page_edges 仍 $AFTER_PE 行）" || no "K1-14 夹具零残留" "残留=$LEFT page_edges $BEFORE_PE→$AFTER_PE"

# 夹具不留孤儿，但现网也不能漏：跨空间/跨页面孤儿行是全库口径，与上面的夹具口径分开算。
ORPHAN=$(sq "SELECT (SELECT count(*) FROM kg_topics t WHERE NOT EXISTS (SELECT 1 FROM spaces s WHERE s.id = t.space_id)) + (SELECT count(*) FROM kg_topic_edges e WHERE NOT EXISTS (SELECT 1 FROM spaces s WHERE s.id = e.space_id)) + (SELECT count(*) FROM kg_topic_docs d WHERE NOT EXISTS (SELECT 1 FROM kg_topics t WHERE t.id = d.topic_id)) + (SELECT count(*) FROM kg_topic_dirty_pages d WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = d.page_id AND p.deleted_at IS NULL))")
[ "$ORPHAN" = 0 ] && ok "K1-14b 全库 kg_* 无孤儿行（空间/话题/页面三类外键都指得到）" || no "K1-14b 全库 kg_* 无孤儿行" "孤儿=$ORPHAN"

printf '\n== 发布口径（前端知识点图数据源）\n'
KGJSON=$(curl -s -b "$KH_JAR" -H "x-csrf-token: ${KH_CSRF:-}" "$KH_BASE/knowledge/spaces/$SPACE/graph?limit=500" -o /tmp/kg-k1-kg.json -w '%{http_code}')
KGRUN=$(python3 -c 'import json;print(json.load(open("/tmp/kg-k1-kg.json")).get("runId") or "")' 2>/dev/null)
KGNODES=$(python3 -c 'import json;d=json.load(open("/tmp/kg-k1-kg.json"));print(len(d.get("nodes") or []))' 2>/dev/null)
ACT=$(sq "SELECT active_run_id FROM knowledge_graph_publications WHERE space_id = '$SPACE'::uuid")
ALLNODES=$(sq "SELECT count(*) FROM knowledge_nodes")
if [ "$KGJSON" = 200 ] && [ -n "$KGRUN" ] && [ "$KGRUN" = "$ACT" ]; then
  ok "K1-19 知识点图按发布口径出数（run=${KGRUN:0:8} = active_run_id，本页 $KGNODES 个节点 / 全库节点表 $ALLNODES 行）"
else
  no "K1-19 知识点图按发布口径出数" "HTTP $KGJSON run=${KGRUN:0:8} active=${ACT:0:8}"
fi
rm -f /tmp/kg-k1-kg.json

printf '\n== 回归层（文档图谱读路径 / 线上问答）\n'
GRAPH=$(curl -s -b "$KH_JAR" -H "x-csrf-token: ${KH_CSRF:-}" "$KH_BASE/graph?spaceIds=$SPACE" -o /tmp/kg-k1-graph.json -w '%{http_code}')
GN=$(python3 -c 'import json;d=json.load(open("/tmp/kg-k1-graph.json"));print(len(d.get("nodes") or []))' 2>/dev/null)
GE=$(python3 -c 'import json;d=json.load(open("/tmp/kg-k1-graph.json"));print(len(d.get("edges") or []))' 2>/dev/null)
[ "$GRAPH" = 200 ] && [ "${GN:-0}" -gt 0 ] && [ "${GE:-0}" -gt 0 ] \
  && ok "K1-15 /graph 未受新列影响（nodes=$GN edges=$GE）" || no "K1-15 /graph 回归" "HTTP $GRAPH nodes=$GN edges=$GE"
rm -f /tmp/kg-k1-graph.json

HEALTH=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$KH_BASE/health")
[ "$HEALTH" = 200 ] && ok "K1-16 /health 200" || no "K1-16 /health 200" "实测 $HEALTH"

M2=$(bash probe-m2-freeze.sh | tail -1)
case "$M2" in
  *"FAIL=0"*) ok "K1-17 M2-A 契约回归 $M2" ;;
  *) no "K1-17 M2-A 契约回归" "$M2" ;;
esac

G=$(bash probe-graph.sh | tail -1)
case "$G" in
  *"FAIL=0"*) ok "K1-18 旧文档图谱探针 $G" ;;
  *) no "K1-18 旧文档图谱探针" "$G" ;;
esac

printf '\nK1 探针：PASS=%s FAIL=%s\n' "$pass" "$fail"
exit "$((fail ? 1 : 0))"
