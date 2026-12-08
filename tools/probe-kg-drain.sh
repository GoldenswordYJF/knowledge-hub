#!/usr/bin/env bash
# 后台空转回归探针：脏行必须收口，不能每 30 秒白起一轮知识图谱抽取。
# 起因（现库实测）：一条指纹陈旧的 knowledge_dirty_pages 行（帧 2/1 相同、指纹 a9418c87… vs
# 当前 3f15e84a…）让发布端的等值 DELETE 永不成立 → 每 30 秒起一轮全量抽取，跑了 4 小时。
# 覆盖：无主脏行清扫（知识层 + 话题层）→ 陈旧指纹行一轮内被消费 → 静默窗口零新 run
#       → 正常正文编辑仍恰好起一轮并收口 → 软删夹具不留僵尸行。
# 夹具自建自删（一个 note 页），不动既有语料正文。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-kg-drain.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
probe_login || exit 1
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }

sql() {
  docker exec -i kh-pg psql -U kh -d kh -E -A -F'|' -v ON_ERROR_STOP=1 <<SQL
$1
SQL
}
one() { sql "$1" | sed -n '2p'; }
# 计数不能拿总数相减：发布时按 KH_KNOWLEDGE_RETAIN_RUNS 会剪掉旧 run，总数会自己变小。
mark() { one "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')"; }
runs_since() { one "SELECT count(*) FROM knowledge_graph_runs WHERE created_at >= '$1'::timestamptz"; }

PAGE=""
purge() {
  [ -n "$PAGE" ] && curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$PAGE" >/dev/null
}
trap purge EXIT

# 1) 无主脏行：软删页留下的行必须在清扫后归零（两个脏表都查）
#    reason='deleted' 的墓碑行是删除路径（acl.service.ts）按设计写的——它就是要指向软删页，
#    等下一轮抽取把该页节点从图里摘掉后由发布端删除；把它算成僵尸会让探针和删除赛跑。
zom_k=$(one "SELECT count(*) FROM knowledge_dirty_pages d
  LEFT JOIN pages p ON p.id = d.page_id AND p.deleted_at IS NULL
  WHERE p.id IS NULL AND d.reason <> 'deleted'")
zom_t=$(one "SELECT count(*) FROM kg_topic_dirty_pages d
  LEFT JOIN pages p ON p.id = d.page_id AND p.deleted_at IS NULL
  WHERE p.id IS NULL")
pend_k=$(one "SELECT count(*) FROM knowledge_dirty_pages d LEFT JOIN pages p ON p.id = d.page_id
  WHERE p.id IS NULL OR p.deleted_at IS NOT NULL")
if [ "$zom_k" = "0" ] && [ "$zom_t" = "0" ]; then
  ok "G-01 两个脏表无「非墓碑」无主行（知识 $zom_k / 话题 $zom_t，待收口的删除行 $pend_k）"
else
  no "G-01 两个脏表无「非墓碑」无主行" "知识 $zom_k、话题 $zom_t 条指向已删/不存在页（reason 非 deleted）"
fi

# 2) 陈旧指纹：种一行帧正确但内容哈希对不上的脏行，发布端仍要收口
SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }
TARGET=$(one "SELECT p.id FROM pages p WHERE p.space_id = '$SPACE'::uuid AND p.deleted_at IS NULL
  AND (SELECT count(*) FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version) > 3
  ORDER BY p.updated_at DESC LIMIT 1")
[ -n "$TARGET" ] || { echo "找不到带块的页"; exit 1; }
t0=$(mark)
sql "INSERT INTO knowledge_dirty_pages (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
     SELECT p.id, p.space_id, p.revision, p.index_version, repeat('0',64), 'indexed', 0, NULL, now()
       FROM pages p WHERE p.id = '$TARGET'::uuid
     ON CONFLICT (page_id) DO UPDATE SET page_revision = EXCLUDED.page_revision, index_version = EXCLUDED.index_version,
       content_hash = EXCLUDED.content_hash, reason = 'indexed', attempts = 0, next_attempt_at = NULL, dirty_at = now();" >/dev/null
gone=""
for _ in $(seq 1 12); do
  sleep 10
  [ "$(one "SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$TARGET'::uuid")" = "0" ] && { gone=yes; break; }
done
delta=$(runs_since "$t0")
if [ -n "$gone" ] && [ "$delta" -le 2 ]; then
  ok "G-02 陈旧指纹脏行被消费（120 秒内消失，新增 run $delta ≤ 2）"
else
  no "G-02 陈旧指纹脏行被消费" "行残留=$(one "SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$TARGET'::uuid")、新增 run $delta"
fi

# 3) 静默窗口：正文不再变化时，连续 3 个对账周期不得再起图谱任务
t1=$(mark)
sleep 100
quiet=$(runs_since "$t1")
if [ "$quiet" = "0" ]; then
  ok "G-03 静默 100 秒零新 run（总数 $(one "SELECT count(*) FROM knowledge_graph_runs")）"
else
  no "G-03 静默 100 秒零新 run" "新增 $quiet（脏行 $(one "SELECT count(*) FROM knowledge_dirty_pages") 条）"
fi

# 4) 健康路径：新建 → 编辑正文 → 必须恰好起一轮并收口（计费尝试不得把正常页挡在门外）
NOTE=$(curl -s -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -d "{\"spaceId\":\"$SPACE\",\"title\":\"KG 空转探针页 Z7731\",\"type\":\"note\",\"content\":{\"markdown\":\"# 探针\\n\\nRK3588 算力 6 TOPS，用于空转回归。\\n\"}}" \
  "$KH_BASE/pages" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
[ -n "$NOTE" ] || { no "G-04 探针页创建" "POST /pages 没返回 id"; printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"; exit 1; }
PAGE="$NOTE"
idx=""
for _ in $(seq 1 15); do
  sleep 4
  [ "$(one "SELECT count(*) FROM chunks WHERE page_id = '$NOTE'::uuid AND index_version = (SELECT index_version FROM pages WHERE id = '$NOTE'::uuid)")" -gt 0 ] && { idx=yes; break; }
done
[ -n "$idx" ] && ok "G-04 新建页完成索引（脏行 $(one "SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$NOTE'::uuid") 条）" \
             || no "G-04 新建页完成索引" "60 秒内没有块"
t2=$(mark)
curl -s -o /dev/null -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X PUT -d '{"markdown":"# 探针\n\nRK3588 算力 6 TOPS；改一次正文，验证正常页不会被派发计费挡在门外。\n"}' "$KH_BASE/pages/$NOTE/content"
drained=""
for _ in $(seq 1 18); do
  sleep 10
  [ "$(one "SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$NOTE'::uuid")" = "0" ] && { drained=yes; break; }
done
delta2=$(runs_since "$t2")
if [ -n "$drained" ] && [ "$delta2" -le 2 ]; then
  ok "G-05 编辑后正常收口（180 秒内脏行归零，新增 run $delta2 ≤ 2）"
else
  no "G-05 编辑后正常收口" "脏行 $(one "SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$NOTE'::uuid AND attempts < 5") 条未收口、新增 run $delta2"
fi

# 5) 软删夹具：脏行要被 run 以 removed 消费掉，且该页节点必须离开活跃发布
#    （曾经为了清僵尸行直接在 reconcile 里删脏行，结果软删页的节点永远留在活跃图里 —— 这条锁住那个回归）
curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$NOTE"
PAGE=""
gone_nodes=""
for _ in $(seq 1 15); do
  sleep 10
  left=$(one "SELECT (SELECT count(*) FROM knowledge_dirty_pages WHERE page_id = '$NOTE'::uuid)
              + (SELECT count(*) FROM kg_topic_dirty_pages WHERE page_id = '$NOTE'::uuid)")
  nn=$(one "SELECT count(DISTINCT n.id) FROM knowledge_nodes n
    JOIN knowledge_graph_publications pb ON pb.active_run_id = n.run_id
    JOIN knowledge_evidence e ON e.node_id = n.id
    JOIN chunks c ON c.id = e.chunk_id WHERE c.page_id = '$NOTE'::uuid")
  [ "$left" = "0" ] && [ "$nn" = "0" ] && { gone_nodes=yes; break; }
done
if [ -n "$gone_nodes" ]; then
  ok "G-06 软删页脏行被消费且节点退出活跃发布"
else
  no "G-06 软删页脏行被消费且节点退出活跃发布" "脏行残留 $left、活跃发布里仍有 $nn 个该页节点"
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
