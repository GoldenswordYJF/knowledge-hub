#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4010}" NODE_ENV=development
export EMBED_BASE_URL="${EMBED_BASE_URL:-http://172.29.64.1:8081/v1}"
export EMBED_MODEL="${EMBED_MODEL:-qwen3-embedding-0.6b}"
export EMBED_DIM="${EMBED_DIM:-1024}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_i_$RUN.txt
rm -f "$AJ"
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
# C.0：模型门禁从 DB 解析；按注入的 EMBED_* 复位 Provider/全局路由（也清掉上轮 disabled 残留）。
set_embed(){ # $1 baseUrl $2 model
  psql "INSERT INTO model_providers (id,name,kind,base_url,models,enabled)
        VALUES ('01900000-0000-7000-8000-00000000e001','local-embed','embedding','$1','[\"$2\"]'::jsonb,true)
        ON CONFLICT (name) DO UPDATE SET kind='embedding', base_url=excluded.base_url, models=excluded.models, enabled=true" >/dev/null
  psql "INSERT INTO model_routes (id,scope_type,scope_id,purpose,provider_id,model)
        SELECT '01900000-0000-7000-8000-00000000e002','global','','embedding',id,'$2' FROM model_providers WHERE name='local-embed'
        ON CONFLICT (scope_type,scope_id,purpose) DO UPDATE SET provider_id=excluded.provider_id, model=excluded.model" >/dev/null
}
set_embed "$EMBED_BASE_URL" "$EMBED_MODEL"
jget(){ echo "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" | head -1; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }

node dist/main.js > smoke_i.log 2>&1 &
SRV=$!
node dist/worker-main.js > smoke_i_worker.log 2>&1 &
WRK=$!
trap 'kill $SRV $WRK 2>/dev/null; rm -f "$AJ"' EXIT
for i in $(seq 1 18); do sleep 5; [ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 $BASE/health)" = "200" ] && break; done
echo "READY after $((i*5))s"
# 等 worker 连上队列
for i in $(seq 1 10); do grep -q "consuming" smoke_i_worker.log 2>/dev/null && break; sleep 2; done
echo "worker: $(grep -c consuming smoke_i_worker.log 2>/dev/null) started"

curl -s -c "$AJ" -o /dev/null -X POST $BASE/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}"
AC=$(csrf "$AJ")
SP=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/spaces -d "{\"name\":\"IDX $RUN\"}"); SID=$(jget "$SP" id)

# 中文 markdown：含标题层级 + 多段，单段刻意超 512 token 触发切分
LONG=$(python3 -c "print('向量数据库通过把文本映射为高维向量来支持语义检索，相似度计算是检索的核心环节。'*18)")
MD="# 知识库总览\n\n${LONG}\n\n## 检索原理\n\n混合检索结合关键词的精确匹配与向量的语义召回，使用倒数排名融合排序。\n\n## 权限模型\n\n页面级 none 例外会屏蔽整棵子树，最近祖先优先。"
CREATE=$(curl -s --max-time 90 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages \
  -d "{\"spaceId\":\"$SID\",\"title\":\"索引测试笔记\",\"content\":{\"markdown\":\"$(echo -e "$MD" | sed ':a;N;$!ba;s/\n/\\n/g')\"}}")
RID=$(jget "$CREATE" id)
chk "note-created" "yes" "$([ -n "$RID" ] && echo yes)"

# 轮询 chunks 落库（嵌入首包可能触发模型加载，给足时间）
cnt=0
for i in $(seq 1 24); do cnt=$(psql "select count(*) from chunks where page_id='$RID'"); [ "${cnt:-0}" -gt 0 ] && break; sleep 3; done
chk "chunks-created" "yes" "$([ "${cnt:-0}" -gt 0 ] && echo yes)"
echo "  chunk count=$cnt"

nullvec=$(psql "select count(*) from chunks where page_id='$RID' and embedding is null")
chk "all-embedded" "0" "$nullvec"
dims=$(psql "select distinct vector_dims(embedding) from chunks where page_id='$RID'")
chk "vector-dim-1024" "1024" "$dims"
iv=$(psql "select index_version from pages where id='$RID'")
chk "index-version-1" "1" "$iv"

# pg_jieba tsv 命中查询词
tsvhit=$(psql "select count(*) from chunks where page_id='$RID' and tsv @@ to_tsquery('jiebacfg','检索')")
chk "jieba-tsv-match" "yes" "$([ "${tsvhit:-0}" -gt 0 ] && echo yes)"

# 多块（长文应切成 >1 块）
chk "multi-chunk" "yes" "$([ "${cnt:-0}" -gt 1 ] && echo yes)"

# C.0 引用重验：翻转前挂一条引用，翻转事务内必须把 chunk_id 重指到新版本并按 anchor 判 stale/ok
AUID=$(psql "select id from users where email='$ADMIN_EMAIL'")
SESS=$(psql "insert into chat_sessions(id,user_id,page_id,scope) values (gen_random_uuid(),'$AUID'::uuid,'$RID'::uuid,'{}'::jsonb) returning id")
MSG=$(psql "insert into chat_messages(id,session_id,user_id,role,content) values (gen_random_uuid(),'$SESS'::uuid,'$AUID'::uuid,'assistant','引用重验测试') returning id")
psql "insert into message_citations(id,message_id,chunk_id,page_id,ordinal,index_version,status,anchor)
      select gen_random_uuid(),'$MSG'::uuid,c.id,'$RID'::uuid,c.ordinal,c.index_version,'ok',c.anchor
        from chunks c where c.page_id='$RID'::uuid and c.ordinal=0 limit 1" >/dev/null
OLDCHUNK=$(psql "select chunk_id from message_citations where message_id='$MSG'::uuid")

# 二次保存 → Worker 先写暂存版本，完成后翻转 index_version 并清理旧版本
REV=$(psql "select revision from pages where id='$RID'")
PUT=$(curl -s --max-time 90 -b "$AJ" -H "x-csrf-token: $AC" -H "if-match: $REV" -H 'Content-Type: application/json' \
  -X PUT $BASE/pages/$RID/content -d "{\"markdown\":\"# 改写\\n\\n## 新增前言\\n\\n这一行让块偏移发生变化。\\n\\n全新内容只讲备份与恢复，RTO 两小时内。\"}")
# 轮询直到指针翻到新版本且旧版本块被清理（重建期旧索引始终可服务）
iv2=$iv
for i in $(seq 1 30); do
  iv2=$(psql "select index_version from pages where id='$RID'")
  oldleft=$(psql "select count(*) from chunks where page_id='$RID' and index_version < $iv2")
  cur=$(psql "select count(*) from chunks where page_id='$RID' and index_version = $iv2")
  [ "${iv2:-0}" -gt "${iv:-0}" ] && [ "${oldleft:-0}" = "0" ] && [ "${cur:-0}" -gt 0 ] && break
  sleep 3
done
chk "index-version-flipped" "yes" "$([ "${iv2:-0}" -gt "${iv:-0}" ] && echo yes)"
chk "old-version-pruned" "0" "$oldleft"
chk "new-version-serving" "yes" "$([ "${cur:-0}" -gt 0 ] && echo yes)"
# 只保留在服务的这一个版本：不存在跨版本残留（旧索引已让位）
mixed=$(psql "select count(*) from chunks c join pages p on p.id=c.page_id where c.page_id='$RID' and c.index_version <> p.index_version")
chk "single-live-version" "0" "$mixed"
nowcnt=$(psql "select count(*) from chunks where page_id='$RID'")
echo "  chunks after re-save=$nowcnt v=$iv2"
dims2=$(psql "select distinct vector_dims(embedding) from chunks where page_id='$RID'")
chk "re-embed-dim-1024" "1024" "$dims2"
# 唯一约束无冲突：同 (page,ordinal,version) 不重复
dup=$(psql "select count(*) from (select ordinal,index_version,count(*) c from chunks where page_id='$RID' group by 1,2 having count(*)>1) t")
chk "no-duplicate-ordinals" "0" "$dup"

# 引用已重指到活版本：anchor 变了 → stale，但 chunk_id 必须非空且属于新版本
CIT=$(psql "select status||'|'||(chunk_id is not null)||'|'||(chunk_id in (select id from chunks where page_id='$RID'::uuid and index_version=$iv2))||'|'||(chunk_id is distinct from '$OLDCHUNK'::uuid) from message_citations where message_id='$MSG'::uuid")
chk "citation-revalidated-stale" "stale|true|true|true" "$CIT"

# 物删页面的引用：清理任务同一事务先写 status，FK 置空 page_id（设计 6.4.1）
DELP=$(curl -s -m 30 -b "$AJ" -H "x-csrf-token: $AC" -H 'Content-Type: application/json' -X POST $BASE/pages -d "{\"spaceId\":\"$SID\",\"title\":\"cite-del-$RUN\"}" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
psql "insert into message_citations(id,message_id,page_id,status,anchor) values (gen_random_uuid(),'$MSG'::uuid,'$DELP'::uuid,'ok','{}'::jsonb)" >/dev/null
psql "begin; update message_citations set status='page_deleted' where page_id='$DELP'::uuid; delete from pages where id='$DELP'::uuid; commit" >/dev/null
chk "citation-page-deleted-null" "page_deleted|true" "$(psql "select status||'|'||(page_id is null) from message_citations where message_id='$MSG'::uuid and status='page_deleted'")"

echo "RESULT pass=$pass fail=$fail"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
