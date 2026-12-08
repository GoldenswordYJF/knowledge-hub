#!/usr/bin/env bash
# 纯图页 OCR 回归探针：webclip 正文图必须「按对象识别一次、按 ordinal 续排进索引、可检索、二次不重烧」。
# 起因：15 个真实 webclip 页挂着 92 张正文图，图片里的文字此前完全不可检索
#       （描述检索 F-11 只有文件名/MIME/大小）。
# 覆盖：入队 → 任务终态 → object_ocr 覆盖率 == min(图数, KH_OCR_MAX_IMAGES) → 图内块带 objectId 锚点
#       → ordinal 连续无撞键 → 图内文字可被检索命中 → 二次重建不再识别已处理对象
#       → note 页（无图）不受影响 → 旧版本块清干净。
# 夹具：只对既有真实页做一次 page 重建（不改正文），另建一个 note 页自删。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-ocr-inline.sh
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

# 目标页：默认 RedKite 光电吊舱（8 张正文图，全是被识别过有字的示意图）
PAGE="${KH_OCR_PROBE_PAGE:-01a210e5-76ce-7e09-9c99-c7714cb90f87}"
NOTE=""
purge() {
  [ -n "$NOTE" ] && curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$NOTE" >/dev/null
}
trap purge EXIT

imgs=$(one "SELECT count(*) FROM page_objects po JOIN objects o ON o.id = po.object_id
  WHERE po.page_id = '$PAGE'::uuid AND po.role = 'attachment' AND o.mime LIKE 'image/%'")
cap="${KH_OCR_MAX_IMAGES:-24}"
[ "$imgs" -gt 0 ] && ok "I-00 目标页有正文图 $imgs 张（上限 $cap）" || { no "I-00 目标页有正文图" "imgs=$imgs，换页或先补抓图"; echo "PROBE abort"; exit 1; }

before_done=$(one "SELECT count(*) FROM object_ocr t WHERE t.object_id IN
  (SELECT po.object_id FROM page_objects po JOIN objects o ON o.id = po.object_id
    WHERE po.page_id='$PAGE'::uuid AND po.role='attachment' AND o.mime LIKE 'image/%')")
before_touch=$(one "SELECT coalesce(max(to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')),'none') FROM object_ocr t
  WHERE t.object_id IN (SELECT po.object_id FROM page_objects po WHERE po.page_id='$PAGE'::uuid AND po.role='attachment')")

# 1) 入队一次 page 重建（走 extractPage 的 webclip 分支 → 内联识别）
# 该路由只回 {pages,embedModel}，jobId 要从 ingestion_jobs 取（scope=page 的重建不返回行 id）
t0=$(one "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')")
resp=$(curl -s -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X POST "$KH_BASE/admin/pages/$PAGE/rebuild-index" -d '{"scope":"page"}')
jid=""
for i in $(seq 1 10); do
  sleep 2
  jid=$(one "SELECT id FROM ingestion_jobs WHERE page_id='$PAGE'::uuid AND kind='rebuild'
    AND created_at >= '$t0'::timestamptz ORDER BY created_at DESC LIMIT 1")
  [ -n "$jid" ] && break
done
[ -n "$jid" ] && ok "I-01 重建入队 job=$jid（响应 $(printf '%s' "$resp" | head -c 40)）" || { no "I-01 重建入队" "$resp"; exit 1; }

# 2) 等任务终态（识别 8 图 ≈ 15 s，嵌入 230 块 ≈ 1 min，留足 7 min）
st=""
for i in $(seq 1 84); do
  sleep 5
  st=$(curl -s -b "$KH_JAR" "$KH_BASE/jobs/$jid" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')
  case "$st" in ready | succeeded | failed | skipped) break ;; esac
done
case "$st" in
  ready | succeeded) ok "I-02 任务终态 $st（轮询 $i 次）" ;;
  *) no "I-02 任务终态" "st=$st（等 420s 未收口）" ;;
esac

# 3) object_ocr 覆盖：处理数 == min(图数, 上限)，且没有 error 之外的漏行
done_n=$(one "SELECT count(*) FROM object_ocr t WHERE t.object_id IN
  (SELECT po.object_id FROM page_objects po JOIN objects o ON o.id = po.object_id
    WHERE po.page_id='$PAGE'::uuid AND po.role='attachment' AND o.mime LIKE 'image/%')")
errs=$(one "SELECT count(*) FROM object_ocr t WHERE t.status='error' AND t.object_id IN
  (SELECT po.object_id FROM page_objects po WHERE po.page_id='$PAGE'::uuid AND po.role='attachment')")
hit=$(one "SELECT count(*) FROM object_ocr t WHERE t.status='ok' AND t.chars > 0 AND t.object_id IN
  (SELECT po.object_id FROM page_objects po WHERE po.page_id='$PAGE'::uuid AND po.role='attachment')")
want=$imgs
[ "$imgs" -gt "$cap" ] && want=$cap
if [ "$done_n" = "$want" ] && [ "$hit" -gt 0 ]; then
  ok "I-03 识别覆盖 $done_n/$want 张（命中 $hit、失败 $errs）"
else
  no "I-03 识别覆盖" "done=$done_n 应为 $want、hit=$hit、errs=$errs"
fi

# 4) 图内块必须进索引且带 objectId 锚点
img_chunks=$(one "SELECT count(*) FROM chunks WHERE page_id='$PAGE'::uuid AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid) AND anchor ? 'objectId'")
[ "$img_chunks" -gt 0 ] && ok "I-04 图内文字块 $img_chunks 个（带 objectId 锚点）" || no "I-04 图内文字块" "anchor 里没有 objectId"

# 5) ordinal 必须连续无重复（撞 @@unique([pageId,ordinal,indexVersion]) 会让整次索引回滚）
dup=$(one "SELECT count(*) FROM (SELECT ordinal FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid) GROUP BY ordinal HAVING count(*)>1) t")
gap=$(one "SELECT (SELECT coalesce(max(ordinal),-1) FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid))
  - (SELECT count(*)-1 FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid))")
first=$(one "SELECT coalesce(min(ordinal),-1) FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid)")
if [ "$dup" = "0" ] && [ "$gap" = "0" ] && [ "$first" = "0" ]; then
  ok "I-05 ordinal 从 0 连续无重复（dup=$dup gap=$gap）"
else
  no "I-05 ordinal 连续" "dup=$dup gap=$gap first=$first"
fi

# 6) 图内文字要真能被检索命中
probe_word=$(one "SELECT left(regexp_replace(split_part(trim(text), chr(10), 1), '[^0-9A-Za-z一-龥]', '', 'g'), 12)
  FROM object_ocr WHERE status='ok' AND chars > 8 AND object_id IN
  (SELECT po.object_id FROM page_objects po WHERE po.page_id='$PAGE'::uuid AND po.role='attachment')
  ORDER BY chars DESC LIMIT 1")
if [ -n "$probe_word" ]; then
  hitpage=$(curl -sN -b "$KH_JAR" -G --data-urlencode "q=$probe_word" --data-urlencode "limit=10" "$KH_BASE/search" |
    python3 -c "
import sys, json
d = json.load(sys.stdin)
print('YES' if any((it.get('pageId') or it.get('page_id')) == '$PAGE' for it in d.get('items', [])) else 'NO')
")
  [ "$hitpage" = "YES" ] && ok "I-06 图内文字「$probe_word」检索命中该页" || no "I-06 图内文字检索" "q=$probe_word 未在前 10 条里出现该页"
else
  no "I-06 图内文字检索" "取不到探针词（识别文本行少？）"
fi

# 7) 二次重建不许重烧已处理的对象
t1=$(one "SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')")
curl -s -o /dev/null -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X POST "$KH_BASE/admin/pages/$PAGE/rebuild-index" -d '{"scope":"page"}'
jid2=""
for i in $(seq 1 10); do
  sleep 2
  jid2=$(one "SELECT id FROM ingestion_jobs WHERE page_id='$PAGE'::uuid AND kind='rebuild'
    AND created_at >= '$t1'::timestamptz ORDER BY created_at DESC LIMIT 1")
  [ -n "$jid2" ] && break
done
st2=""
for i in $(seq 1 60); do
  sleep 5
  st2=$(curl -s -b "$KH_JAR" "$KH_BASE/jobs/$jid2" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')
  case "$st2" in ready | succeeded | failed | skipped) break ;; esac
done
after_touch=$(one "SELECT coalesce(max(to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS')),'none') FROM object_ocr t
  WHERE t.object_id IN (SELECT po.object_id FROM page_objects po WHERE po.page_id='$PAGE'::uuid AND po.role='attachment')")
note2=$(curl -s -b "$KH_JAR" "$KH_BASE/jobs/$jid2" | grep -c "正文图" || true)
if [ "$st2" = "ready" ] || [ "$st2" = "succeeded" ]; then
  if [ "$after_touch" = "$before_touch" ] && [ "$note2" = "0" ]; then
    ok "I-07 二次重建未重烧（object_ocr 未变、任务无识别小结）"
  else
    no "I-07 二次重建未重烧" "updated_at $before_touch → $after_touch，任务提到正文图 $note2 次"
  fi
else
  no "I-07 二次重建未重烧" "第二次任务 st=$st2"
fi

# 8) 无图页不受影响：note 页正文块不该带 objectId
SPACE=$(one "SELECT space_id FROM pages WHERE id='$PAGE'::uuid")
NOTE=$(curl -s -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -d "{\"spaceId\":\"$SPACE\",\"title\":\"OCR 内联探针页 Z7732\",\"type\":\"note\",\"content\":{\"markdown\":\"# 探针\\n\\n这段正文与图片识别无关，只验证无图页不受影响。\\n\"}}" \
  "$KH_BASE/pages" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id",""))' 2>/dev/null)
sleep 45
bad=$(one "SELECT count(*) FROM chunks WHERE page_id='$NOTE'::uuid AND anchor ? 'objectId'")
cnt=$(one "SELECT count(*) FROM chunks WHERE page_id='$NOTE'::uuid")
if [ -n "$NOTE" ] && [ "$bad" = "0" ] && [ "$cnt" -gt 0 ]; then
  ok "I-08 无图 note 页正常索引（$cnt 块、objectId 锚点 $bad）"
else
  no "I-08 无图 note 页" "id=$NOTE chunks=$cnt 带 objectId=$bad"
fi

# 9) 翻转后不留"无主"的旧版本块：仍存活的旧行必须是活/留存任务的证据锚点
#    （证据按 (page_id, ordinal, index_version) 指回抽取那一刻的内容，删了图节点就追不回出处，
#     所以清理只删无锚点的；断言"旧版本=0"会把正常的证据滞留当成回归。）
old_orphan=$(one "SELECT count(*) FROM chunks c WHERE c.page_id='$PAGE'::uuid
  AND c.index_version <> (SELECT index_version FROM pages WHERE id='$PAGE'::uuid)
  AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.chunk_id = c.id)")
old_kept=$(one "SELECT count(*) FROM chunks c WHERE c.page_id='$PAGE'::uuid
  AND c.index_version <> (SELECT index_version FROM pages WHERE id='$PAGE'::uuid)")
live=$(one "SELECT count(*) FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version = (SELECT index_version FROM pages WHERE id='$PAGE'::uuid)")
dup_live=$(one "SELECT count(*) FROM (SELECT ordinal FROM chunks WHERE page_id='$PAGE'::uuid
  AND index_version=(SELECT index_version FROM pages WHERE id='$PAGE'::uuid) GROUP BY ordinal HAVING count(*)>1) t")
if [ "$old_orphan" = "0" ] && [ "$live" -gt 0 ] && [ "$dup_live" = "0" ]; then
  ok "I-09 活版本 $live 块、旧版本残留 $old_kept 条全部有证据锚点（无主 0）"
else
  no "I-09 旧版本块清理" "无主旧行 $old_orphan、活版本 $live 块、活版本重复序 $dup_live"
fi

printf '\n内联 OCR 探针：PASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
