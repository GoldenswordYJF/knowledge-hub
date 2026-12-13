#!/usr/bin/env bash
# 小秘书 S1 验收：CRUD、前置/后置、环、完成门禁、AI 提取/拆解（模型不可用则 SKIP）、知识库隔离。
# bulk 不调用模型（仅入参校验 + 批量落库），因此无条件执行，不随 extract 一起跳过。
# 运行：wsl.exe -d ubuntu-fpga -- bash -lc 'bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-secretary-s1.sh'
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
# secretary 不在 legacyApiRewrite 的白名单里，必须走 /api/v1 前缀（根路径会 404）。
API="${API:-http://127.0.0.1:4000/api/v1}"
OUT="$ROOT/var/secretary-s1"; mkdir -p "$OUT"
pass=0; fail=0; skip=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
skp(){ echo "SKIP $1 ($2)"; skip=$((skip+1)); }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
jget(){ python3 -c "import json,sys;d=json.load(open('$1'));print($2)" 2>/dev/null; }

ORIG_HASH=""; SWAPPED=0; IDS_FILE="$OUT/ids.txt"; : > "$IDS_FILE"
# mk 在 $(...) 子 shell 里调用，改不了父 shell 变量：id 落文件，cleanup 再读。
note_id(){ [ -n "$1" ] && printf '%s\n' "$1" >> "$IDS_FILE"; }
cleanup(){
  IDS=$(tr '\n' ' ' < "$IDS_FILE" 2>/dev/null)
  if [ -n "${IDS// /}" ]; then
    ARR=$(printf "'%s'," $IDS); ARR=${ARR%,}
    psql "DELETE FROM secretary_task_deps WHERE task_id IN ($ARR) OR depends_on_id IN ($ARR)" >/dev/null
    psql "DELETE FROM secretary_tasks WHERE id IN ($ARR)" >/dev/null
  fi
  # 兜底：按探针标题前缀清一遍，防止 id 收集漏项留下夹具。
  psql "DELETE FROM secretary_task_deps WHERE task_id IN (SELECT id FROM secretary_tasks WHERE title LIKE 'SEC-PROBE-%') OR depends_on_id IN (SELECT id FROM secretary_tasks WHERE title LIKE 'SEC-PROBE-%')" >/dev/null
  psql "DELETE FROM secretary_tasks WHERE title LIKE 'SEC-PROBE-%'" >/dev/null
  echo "fixtures-cleaned-left=$(psql "SELECT count(*) FROM secretary_tasks WHERE title LIKE 'SEC-PROBE-%'")"
  if [ "$SWAPPED" = "1" ]; then
    psql "UPDATE users SET password_hash='$ORIG_HASH' WHERE email='admin@kh.local'" >/dev/null
    [ "$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")" = "$ORIG_HASH" ] && echo HASH_RESTORED_OK || echo HASH_RESTORE_FAILED
  fi
}
trap cleanup EXIT

ORIG_HASH=$(psql "SELECT password_hash FROM users WHERE email='admin@kh.local'")
[ -n "$ORIG_HASH" ] || { echo "取不到管理员哈希"; exit 1; }
TMPHASH=$(cd apps/api && node -e 'require("argon2").hash("change_me_admin").then(h=>console.log(h))')
psql "UPDATE users SET password_hash='$TMPHASH' WHERE email='admin@kh.local'" >/dev/null; SWAPPED=1
source "$ROOT/tools/probe-lib.sh"; probe_login || { echo "登录失败"; exit 1; }

post(){ curl -s -o "$2" -w '%{http_code}' -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" -X "$1" -d "$3" "$API$4"; }
get(){ curl -s -o "$1" -w '%{http_code}' -b "$KH_JAR" "$API$2"; }
# mk 在 $(...) 子 shell 里跑：状态码与 id 都落文件，断言再读文件（改不了父 shell 变量）。
mk(){ # $1=title $2=slug
  local code id
  code=$(post POST "$OUT/mk-$2.json" "{\"title\":\"$1\"}" /secretary/tasks)
  printf '%s' "$code" > "$OUT/mk-$2.code"
  id=$(jget "$OUT/mk-$2.json" 'd["id"]')
  note_id "$id"; printf '%s' "$id"
}

TS=$(date +%s)
A=$(mk "SEC-PROBE-$TS-A" a); B=$(mk "SEC-PROBE-$TS-B" b)
chk create-A-201 201 "$(cat "$OUT/mk-a.code" 2>/dev/null)"
chk create-A-id yes "$([ -n "$A" ] && echo yes || echo no)"
chk create-B-201 201 "$(cat "$OUT/mk-b.code" 2>/dev/null)"
chk create-B-body yes "$(jget "$OUT/mk-b.json" '"yes" if d.get("id") and d.get("title") and "status" in d else "no"')"
CODE=$(post PUT "$OUT/dep.json" "{\"dependsOn\":[\"$B\"]}" "/secretary/tasks/$A/dependencies"); chk dep-put 200 "$CODE"
get "$OUT/a.json" "/secretary/tasks/$A" >/dev/null; chk dep-visible yes "$(jget "$OUT/a.json" '"yes" if d["dependsOn"] else "no"')"
get "$OUT/b.json" "/secretary/tasks/$B" >/dev/null; chk blocks-visible yes "$(jget "$OUT/b.json" '"yes" if d["blocks"] else "no"')"
CODE=$(post PUT "$OUT/cyc.json" "{\"dependsOn\":[\"$A\"]}" "/secretary/tasks/$B/dependencies"); chk cycle-409 409 "$CODE"
chk cycle-code SECRETARY_CYCLE "$(jget "$OUT/cyc.json" 'd["error"]["code"]')"
CODE=$(post PATCH "$OUT/done.json" '{"status":"done"}' "/secretary/tasks/$A"); chk done-guard 409 "$CODE"
chk guard-code SECRETARY_DEPENDENCY_OPEN "$(jget "$OUT/done.json" 'd["error"]["code"]')"
chk guard-details yes "$(jget "$OUT/done.json" '"yes" if (d["error"].get("details") or {}).get("openDependencies") else "no"')"
# 列表的 openDeps 是 Web「前置 N」的依据，单独断言一次。
get "$OUT/list.json" "/secretary/tasks?limit=100&tz=Asia%2FShanghai" >/dev/null
chk list-openDeps 1 "$(jget "$OUT/list.json" 'next((t["openDeps"] for t in d["items"] if t["id"]=="'"$A"'"), -1)')"
CODE=$(post PATCH "$OUT/force.json" '{"status":"done","force":true}' "/secretary/tasks/$A"); chk force-done 200 "$CODE"
chk force-status done "$(jget "$OUT/force.json" 'd["status"]')"
post PATCH "$OUT/bdone.json" '{"status":"done"}' "/secretary/tasks/$B" >/dev/null

# bulk 不依赖模型路由：无条件执行。
CODE=$(post POST "$OUT/bulk.json" '{"tasks":[{"title":"SEC-PROBE-BULK-A"},{"title":"SEC-PROBE-BULK-B","dependsOn":[0]}],"sourceText":"probe"}' /secretary/tasks/bulk)
chk bulk 201 "$CODE"
BID=$(jget "$OUT/bulk.json" 'd["tasks"][0]["id"]'); BID2=$(jget "$OUT/bulk.json" 'd["tasks"][1]["id"]'); note_id "$BID"; note_id "$BID2"
chk bulk-edges 1 "$(jget "$OUT/bulk.json" 'd["edges"]')"
# 越界依赖下标必须 400（不是静默丢弃）。
CODE=$(post POST "$OUT/bulkbad.json" '{"tasks":[{"title":"SEC-PROBE-BULK-C","dependsOn":[2]},{"title":"SEC-PROBE-BULK-D"}]}' /secretary/tasks/bulk)
chk bulk-bad-index-400 400 "$CODE"
chk bulk-bad-code VALIDATION_ERROR "$(jget "$OUT/bulkbad.json" 'd["error"]["code"]')"
# 若上面意外成功（201），把落库的两条也纳入清理。
if [ "$CODE" = "201" ]; then
  note_id "$(jget "$OUT/bulkbad.json" 'next((t["id"] for t in d["tasks"]), "")')"; note_id "$(jget "$OUT/bulkbad.json" 'd["tasks"][1]["id"]')"
fi

# 删除：软删后详情必须 404（spec §10.1 #2）；夹具单独建一条，避免影响上面关系链。
D=$(mk "SEC-PROBE-$TS-DEL" del)
CODE=$(curl -s -o "$OUT/del.json" -w '%{http_code}' -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$API/secretary/tasks/$D")
chk delete-200 200 "$CODE"
chk delete-ok yes "$(jget "$OUT/del.json" '"yes" if d.get("ok") else "no"')"
CODE=$(get "$OUT/del-get.json" "/secretary/tasks/$D"); chk delete-detail-404 404 "$CODE"
# 跨账号 404：只有库里确实存在第二名用户才具备条件；本库仅 admin，按约束不建用户。
OTHERS=$(psql "SELECT count(*) FROM users WHERE email <> 'admin@kh.local'")
if [ -n "$OTHERS" ] && [ "$OTHERS" != "0" ]; then
  skp cross-user-404 "库中另有 $OTHERS 名用户，但探针无其登录凭证（不创建用户、不改他人哈希）"
else
  skp cross-user-404 "库中只有 admin 用户（按约束不创建用户），跨账号 404 未验证"
fi

CODE=$(post POST "$OUT/ext.json" '{"text":"周五前把季度报告发给老王，下周三交报销","tz":"Asia/Shanghai"}' /secretary/tasks/extract)
XCODE=$(jget "$OUT/ext.json" 'd.get("error",{}).get("code","")')
# 只有 503 + SECRETARY_EXTRACT_UNAVAILABLE（模型/路由不可用）才 SKIP；422 SECRETARY_EXTRACT_INVALID
# 说明模型在但吐了坏 JSON，必须 FAIL，不能被当成「环境不可用」放过。
if [ "$CODE" = "503" ] && [ "$XCODE" = "SECRETARY_EXTRACT_UNAVAILABLE" ]; then
  skp extract "503 $XCODE: $(jget "$OUT/ext.json" 'd["error"]["message"]')"
elif [ "$CODE" = "200" ]; then
  chk extract 200 "$CODE"; chk extract-shape yes "$(jget "$OUT/ext.json" '"yes" if isinstance(d.get("tasks"),list) else "no"')"
else
  chk extract "200|503+SECRETARY_EXTRACT_UNAVAILABLE" "$CODE/$XCODE"
fi

G=$(mk "SEC-PROBE-$TS-GOAL" goal)
CODE=$(post POST "$OUT/dec.json" '{"tz":"Asia/Shanghai"}' "/secretary/tasks/$G/decompose")
XCODE=$(jget "$OUT/dec.json" 'd.get("error",{}).get("code","")')
if [ "$CODE" = "503" ] && [ "$XCODE" = "SECRETARY_EXTRACT_UNAVAILABLE" ]; then
  skp decompose "503 $XCODE: $(jget "$OUT/dec.json" 'd["error"]["message"]')"
elif [ "$CODE" = "200" ]; then
  chk decompose 200 "$CODE"
  chk decompose-count yes "$(jget "$OUT/dec.json" '"yes" if 1 <= len(d["tasks"]) <= 20 else "no"')"
else
  chk decompose "200|503+SECRETARY_EXTRACT_UNAVAILABLE" "$CODE/$XCODE"
fi

chk isolation 0 "$(psql "SELECT count(*) FROM pages WHERE title LIKE 'SEC-PROBE-$TS-%'")"
# 隔离是双向的：知识库检索里也不允许召回探针标题。注意 /search 是语义召回（任意 q 都会返回近邻），
# 所以不能断言 items 为空，只能按标题精确匹配探针前缀。
CODE=$(get "$OUT/search.json" "/search?q=SEC-PROBE-$TS&limit=20")
chk isolation-search-200 200 "$CODE"
chk isolation-search-hits 0 "$(jget "$OUT/search.json" 'sum(1 for i in (d.get("items") or []) if "SEC-PROBE-'"$TS"'" in (i.get("title") or ""))')"
echo "RESULT pass=$pass fail=$fail skip=$skip artifacts=$OUT"
exit $fail
