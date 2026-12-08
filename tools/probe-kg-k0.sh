#!/usr/bin/env bash
# K0 抽取修复的现网探针：脏页重跑后「整批失败」是否消失、脏页是否脱离耗尽、线上问答是否不劣化。
# 运行（WSL 内，需 API+worker 已加载新 dist）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-kg-k0.sh
# 写库动作：把目标空间的耗尽脏页 attempts 归零（等价于代码内 resetRetry 路径）并触发一次 build；
# 会新建 run 并可能翻转这些空间的 active_run_id（知识点召回默认关，线上问答不受影响）。
# 跳过现网部分（只跑单元）：K0_LIVE=0
set -uo pipefail
cd "$(dirname "$0")" || exit 1
export KH_BASE="${KH_BASE:-http://127.0.0.1:4000/api/v1}"
source ./probe-lib.sh
SPACES="${KH_KG_K0_SPACES:-01a1fd42-0644-729c-8214-0c413e4ceea7}"
TIMEOUT="${KH_KG_K0_TIMEOUT:-2400}"
LIVE="${K0_LIVE:-1}"
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s  %s\n' "$1" "$2"; fail=$((fail + 1)); }
sq() { docker exec kh-pg psql -q -tA -U kh -d kh -c "$1" 2>/dev/null | tr -d '\r'; }
post() { curl -sS -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -H 'content-type: application/json' "$@"; }

printf '== 单元层（纯函数，不联网不写库）\n'
if node probe-kg-k0.mjs > /tmp/kg-k0-unit.out 2>&1; then
  ok "K0-00 单元探针全绿（$(tail -1 /tmp/kg-k0-unit.out)）"
else
  no "K0-00 单元探针全绿" "$(grep -a FAIL /tmp/kg-k0-unit.out | head -3 | tr '\n' ' ')"
fi
rm -f /tmp/kg-k0-unit.out

[ "$LIVE" = 1 ] || { printf '\nK0 探针（仅单元）：PASS=%s FAIL=%s\n' "$pass" "$fail"; exit "$((fail ? 1 : 0))"; }

probe_login || { no "K0-01 登录" "无 kh_csrf"; printf 'PASS=%s FAIL=%s\n' "$pass" "$fail"; exit 1; }
MARK=$(sq "SELECT to_char(now(),'YYYY-MM-DD HH24:MI:SS')")
printf '\n== 现网层（基线 @ %s，目标空间 %s）\n' "$MARK" "$SPACES"
BEFORE_DIRTY5=$(sq "SELECT count(*) FROM knowledge_dirty_pages WHERE attempts >= 5")
printf '基线：耗尽脏页=%s\n' "$BEFORE_DIRTY5"

IFS=','
for SPACE in $SPACES; do
  # 先等在途 run 收尾：build 对同空间 queued/running 直接 409，否则整轮现网断言全部失去意义。
  waited=0
  while [ "$waited" -lt "$TIMEOUT" ]; do
    busy=$(sq "SELECT count(*) FROM knowledge_graph_runs WHERE space_id = '$SPACE'::uuid AND status IN ('queued','running')")
    [ "${busy:-1}" = 0 ] && break
    sleep 15
    waited=$((waited + 15))
    [ $((waited % 120)) -eq 0 ] && printf '  …等待 %s 在途 run=%s\n' "${SPACE:0:8}" "$busy"
  done
  sq "UPDATE knowledge_dirty_pages SET attempts = 0, next_attempt_at = NULL
       WHERE space_id = '$SPACE'::uuid AND attempts >= 5" > /dev/null
  code=$(post -o /dev/null -w '%{http_code}' -X POST "$KH_BASE/knowledge/spaces/$SPACE/build" -d '{}')
  printf 'build space=%s -> HTTP %s\n' "${SPACE:0:8}" "$code"
  [ "$code" = 200 ] || [ "$code" = 201 ] || no "K0-02 build 接受（空间 ${SPACE:0:8}）" "HTTP $code"
done
unset IFS

printf '\n== 等待抽取完成（上限 %ss）\n' "$TIMEOUT"
waited=0
while [ "$waited" -lt "$TIMEOUT" ]; do
  busy=$(sq "SELECT count(*) FROM knowledge_graph_runs WHERE space_id IN ($(printf '%s' "$SPACES" | sed "s/[^,][^,]*/'&'/g")) AND status IN ('queued','running')")
  [ "${busy:-1}" = 0 ] && break
  sleep 20
  waited=$((waited + 20))
  [ $((waited % 120)) -eq 0 ] && printf '  …%ss 未终态 run=%s\n' "$waited" "$busy"
done
printf '等待结束 waited=%ss\n' "$waited"

NEW_LENGTH=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE status = 'failed' AND error_message LIKE '%finish_reason=length%' AND updated_at > '$MARK'::timestamptz")
NEW_LENGTH_SKIP=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE status = 'skipped' AND error_message LIKE '%截断%' AND updated_at > '$MARK'::timestamptz")
NEW_NOTINDEXED=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE error_message LIKE '%尚未完成索引%' AND updated_at > '$MARK'::timestamptz")
NEW_REPAIR500=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE error_message LIKE '%SyntaxError%' AND updated_at > '$MARK'::timestamptz")
NEW_FAILED=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE status = 'failed' AND updated_at > '$MARK'::timestamptz")
NEW_EXTRACTED=$(sq "SELECT count(*) FROM knowledge_run_pages WHERE status = 'extracted' AND updated_at > '$MARK'::timestamptz")
NEW_PUBLISHED=$(sq "SELECT count(*) FROM knowledge_graph_runs WHERE created_at > '$MARK'::timestamptz AND status = 'published'")
AFTER_DIRTY5=$(sq "SELECT count(*) FROM knowledge_dirty_pages WHERE attempts >= 5")
printf '\n== 新增计数：extracted=%s failed=%s 截断跳过=%s length失败=%s 未索引=%s repair500=%s 发布=%s；耗尽脏页 %s→%s\n' \
  "$NEW_EXTRACTED" "$NEW_FAILED" "$NEW_LENGTH_SKIP" "$NEW_LENGTH" "$NEW_NOTINDEXED" "$NEW_REPAIR500" "$NEW_PUBLISHED" "$BEFORE_DIRTY5" "$AFTER_DIRTY5"

[ "$NEW_LENGTH" = 0 ] && ok "K0-03 截断不再留下阻断发布的 failed 页（跳过 $NEW_LENGTH_SKIP 篇）" || no "K0-03 截断页不得为 failed" "实测 $NEW_LENGTH"
[ "$NEW_NOTINDEXED" = 0 ] && ok "K0-04 新增「尚未完成索引」失败 = 0（调度竞态守卫生效）" || no "K0-04 新增「尚未完成索引」失败 = 0" "实测 $NEW_NOTINDEXED"
[ "$NEW_REPAIR500" = 0 ] && ok "K0-05 新增 repair 轮 500（SyntaxError）= 0" || no "K0-05 新增 repair 轮 500 = 0" "实测 $NEW_REPAIR500"
[ "$NEW_EXTRACTED" -gt 0 ] && ok "K0-06 本轮有页面抽取成功（$NEW_EXTRACTED 篇）" || no "K0-06 本轮有页面抽取成功" "extracted=0"
[ "$NEW_PUBLISHED" -gt 0 ] && ok "K0-06b 本轮新 run 完成发布（$NEW_PUBLISHED 个）" || no "K0-06b 本轮新 run 完成发布" "published=0"
# retention 回归：删退役 run 前先置空 created_in_run_id，否则作用域触发器把整次发布回滚。
NEW_SCOPETRG=$(sq "SELECT count(*) FROM knowledge_graph_runs WHERE error_message LIKE '%scope mismatch%' AND created_at > '$MARK'::timestamptz")
RUNS_KEPT=$(sq "SELECT count(*) FROM knowledge_graph_runs WHERE space_id IN ($(printf '%s' "$SPACES" | sed "s/[^,][^,]*/'&'/g"))")
[ "$NEW_SCOPETRG" = 0 ] && ok "K0-10 发布期不再触发 node scope mismatch" || no "K0-10 发布期不再触发 node scope mismatch" "实测 $NEW_SCOPETRG"
[ "$RUNS_KEPT" -le 12 ] && ok "K0-11 run 表按 retainRuns 收敛（本轮后 $RUNS_KEPT 行）" || no "K0-11 run 表按 retainRuns 收敛" "实测 $RUNS_KEPT 行 > 12"

# 样例三篇（README / cuas-simulation / RedKite）在活跃发布里应有节点与证据
for TITLE in "使用说明 README" "2026-11-25-cuas-simulation" "RedKite 光电吊舱"; do
  got=$(sq "SELECT count(DISTINCT ev.node_id) FROM knowledge_evidence ev
             JOIN knowledge_graph_publications p ON p.active_run_id = ev.run_id
             JOIN pages pg ON pg.id = ev.page_id
            WHERE pg.title LIKE '${TITLE}%' AND pg.deleted_at IS NULL")
  [ "${got:-0}" -gt 0 ] && ok "K0-07 「${TITLE}」活跃发布有证据节点（$got 个）" || no "K0-07 「${TITLE}」活跃发布有证据节点" "实测 0"
done

printf '\n== 回归层（线上问答 / M2 契约）\n'
HEALTH=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$KH_BASE/health")
[ "$HEALTH" = 200 ] && ok "K0-08 /health 200" || no "K0-08 /health 200" "实测 $HEALTH"
probe_chat "ZYNQ 的 PS 和 PL 各自负责什么？" | tail -4
M2=$(bash probe-m2-freeze.sh | tail -1)
case "$M2" in
  *"FAIL=0"*) ok "K0-09 M2-A 契约回归 $M2" ;;
  *) no "K0-09 M2-A 契约回归" "$M2" ;;
esac

printf '\nK0 探针：PASS=%s FAIL=%s\n' "$pass" "$fail"
exit "$((fail ? 1 : 0))"
