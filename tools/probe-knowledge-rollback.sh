#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1
DB="kh_kg_rollback_$$"
OUT="var/tmp/kg-rollback-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$OUT"
cleanup() {
  if [ "${KEEP_ROLLBACK_DB:-0}" != "1" ]; then
    docker exec kh-pg dropdb -U kh --if-exists "$DB" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker exec kh-pg createdb -U kh "$DB"
docker exec kh-pg pg_dump -U kh -d kh --schema-only > "$OUT/schema.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 -f - < "$OUT/schema.sql"
apply() {
  local file="$1"
  docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 -f - < "$file"
}

down() {
  if [ "$1" = "20261125180000_knowledge_review_run_scope" ] && [ "$(docker exec kh-pg psql -q -tA -U kh -d "$DB" -c "SELECT count(*) FROM information_schema.columns WHERE table_name='knowledge_node_reviews' AND column_name='run_id'")" != "1" ]; then
    return
  fi
  apply "apps/api/prisma/migrations/$1/down.sql"
}

if [ "$(docker exec kh-pg psql -q -tA -U kh -d "$DB" -c "SELECT count(*) FROM information_schema.columns WHERE table_name='knowledge_node_reviews' AND column_name='run_id'")" != "1" ]; then
  apply "apps/api/prisma/migrations/20261125180000_knowledge_review_run_scope/migration.sql"
fi

verify_absent() {
  docker exec kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF to_regclass('public.knowledge_graph_runs') IS NOT NULL
     OR to_regclass('public.knowledge_nodes') IS NOT NULL
     OR to_regclass('public.knowledge_evidence') IS NOT NULL THEN
    RAISE EXCEPTION 'knowledge graph tables still exist';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='spaces' AND column_name IN ('graph_generation','curation_version'))
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pages' AND column_name='indexed_revision') THEN
    RAISE EXCEPTION 'knowledge graph columns still exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='model_routes_purpose_check'
      AND pg_get_constraintdef(oid) LIKE '%knowledge_extract%'
  ) THEN
    RAISE EXCEPTION 'knowledge_extract route constraint still exists';
  END IF;
END
$$;
SQL
}

verify_present() {
  docker exec kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF to_regclass('public.knowledge_graph_runs') IS NULL
     OR to_regclass('public.knowledge_nodes') IS NULL
     OR to_regclass('public.knowledge_evidence') IS NULL THEN
    RAISE EXCEPTION 'knowledge graph tables missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='spaces' AND column_name='graph_generation')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pages' AND column_name='indexed_revision') THEN
    RAISE EXCEPTION 'knowledge graph columns missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='knowledge_nodes_unique_key'
      AND pg_get_constraintdef(oid) LIKE '%normalized_name%'
      AND pg_get_constraintdef(oid) LIKE '%sense%'
  ) THEN
    RAISE EXCEPTION 'canonical node identity constraint missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='model_routes_purpose_check'
      AND pg_get_constraintdef(oid) LIKE '%knowledge_extract%'
  ) THEN
    RAISE EXCEPTION 'knowledge_extract route constraint missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='knowledge_run_pages' AND column_name='retry_deferred_at')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='knowledge_node_reviews' AND column_name='run_id') THEN
    RAISE EXCEPTION 'retry/review scope columns missing';
  END IF;
END
$$;
SQL
}

for migration in \
  20261126230000_knowledge_lineage_repair \
  20261126220000_knowledge_cursor_repair \
  20261126210000_knowledge_empty_note_reindex \
  20261126200000_knowledge_empty_note_repair \
  20261125180000_knowledge_review_run_scope \
  20261125170000_knowledge_retry_backoff \
  20261125160000_knowledge_identity_fix \
  20261125150000_knowledge_node_identity \
  20261125140000_knowledge_cleanup \
  20261125130000_knowledge_relation_quote \
  20261125120000_knowledge_graph; do
  down "$migration"
done
verify_absent
printf 'PASS  down 1800→1200：表、列与旧路由约束恢复\n'

docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO users (id,email,name,password_hash) VALUES ('00000000-0000-0000-0000-000000000010','migration@probe.kh.local','migration','x');
INSERT INTO spaces (id,name,slug,owner_id) VALUES ('00000000-0000-0000-0000-000000000011','migration','migration','00000000-0000-0000-0000-000000000010');
INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by) VALUES ('00000000-0000-0000-0000-000000000012','00000000-0000-0000-0000-000000000011','note','unindexed','{"markdown":"never indexed"}'::jsonb,'00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000010');
SQL

for migration in \
  20261125120000_knowledge_graph \
  20261125130000_knowledge_relation_quote \
  20261125140000_knowledge_cleanup \
  20261125150000_knowledge_node_identity \
  20261125160000_knowledge_identity_fix \
  20261125170000_knowledge_retry_backoff \
  20261125180000_knowledge_review_run_scope \
  20261125190000_knowledge_integrity_repair; do
  apply "apps/api/prisma/migrations/$migration/migration.sql"
done
verify_present
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT indexed_revision FROM pages WHERE id='00000000-0000-0000-0000-000000000012') IS NOT NULL THEN
   RAISE EXCEPTION 'unindexed page was falsely marked indexed';
 END IF;
END $$;
SQL
printf 'PASS  up 1200→1900：新表、列与约束恢复，无 chunk 页不伪标已索引\n'

docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO users (id,email,name,password_hash) VALUES ('00000000-0000-0000-0000-000000000001','rollback@probe.kh.local','rollback','x');
INSERT INTO spaces (id,name,slug,owner_id) VALUES ('00000000-0000-0000-0000-000000000002','rollback','rollback','00000000-0000-0000-0000-000000000001');
INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by) VALUES ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000002','note','rollback','{}','00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001');
INSERT INTO knowledge_graph_runs (id,space_id,status,base_generation,extractor_version,prompt_version,schema_version) VALUES ('00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000002','published',0,'x','x','x');
INSERT INTO knowledge_nodes (id,space_id,type,name,normalized_name,sense,created_in_run_id) VALUES
 ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000002','concept','同名','同名','义项一','00000000-0000-0000-0000-000000000004'),
 ('00000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000002','concept','同名','同名','义项二','00000000-0000-0000-0000-000000000004');
INSERT INTO knowledge_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason,attempts,next_attempt_at) VALUES ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000002',1,1,repeat('a',64),'edited',2,now());
INSERT INTO knowledge_graph_runs (id,space_id,status,base_generation,extractor_version,prompt_version,schema_version) VALUES ('00000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000002','failed',0,'x','x','x');
INSERT INTO knowledge_run_pages (run_id,page_id,page_revision,index_version,content_hash,retry_deferred_at) VALUES ('00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000003',1,1,repeat('a',64),now());
INSERT INTO knowledge_relations (id,run_id,space_id,src_node_id,dst_node_id,type,relation_key,confidence) VALUES ('00000000-0000-0000-0000-000000000008','00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000006','uses',repeat('b',64),0.9);
INSERT INTO knowledge_evidence (id,run_id,node_id,page_id,page_revision,index_version,content_hash,quote,quote_hash,start_offset,end_offset,anchor,confidence) VALUES
 ('00000000-0000-0000-0000-000000000013','00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000003',1,1,repeat('a',64),'同名',encode(sha256(convert_to('同名', 'UTF8')), 'hex'),0,2,'{}',0.9),
 ('00000000-0000-0000-0000-000000000014','00000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000003',1,1,repeat('a',64),'同名',encode(sha256(convert_to('同名', 'UTF8')), 'hex'),0,2,'{}',0.9);
INSERT INTO knowledge_relation_evidence (id,relation_id,src_evidence_id,dst_evidence_id,quote,quote_hash,start_offset,end_offset) VALUES
 ('00000000-0000-0000-0000-000000000015','00000000-0000-0000-0000-000000000008','00000000-0000-0000-0000-000000000013','00000000-0000-0000-0000-000000000014','同名',encode(sha256(convert_to('同名', 'UTF8')), 'hex'),0,2);
INSERT INTO knowledge_node_reviews (node_id,run_id,status,reviewed_at) VALUES
 ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000004','confirmed',now()-interval '1 hour'),
 ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000007','rejected',now());
INSERT INTO knowledge_relation_reviews (relation_key,run_id,status,reviewed_at) VALUES
 (repeat('b',64),'00000000-0000-0000-0000-000000000004','confirmed',now()-interval '1 hour'),
 (repeat('b',64),'00000000-0000-0000-0000-000000000007','rejected',now());
SQL
apply "apps/api/prisma/migrations/20261125180000_knowledge_review_run_scope/down.sql"
docker exec kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name IN ('knowledge_dirty_pages','knowledge_run_pages','knowledge_node_reviews','knowledge_relation_reviews') AND column_name IN ('attempts','next_attempt_at','retry_deferred_at','run_id')) THEN RAISE EXCEPTION 'retry/review columns remain'; END IF;
 IF (SELECT count(*) FROM knowledge_nodes) <> 2 THEN RAISE EXCEPTION 'business nodes lost'; END IF;
 IF (SELECT count(*) FROM knowledge_node_reviews WHERE status='rejected') <> 1 OR (SELECT count(*) FROM knowledge_relation_reviews WHERE status='rejected') <> 1 THEN RAISE EXCEPTION 'latest review not preserved'; END IF;
END $$;
SQL
apply "apps/api/prisma/migrations/20261125180000_knowledge_review_run_scope/migration.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM knowledge_node_reviews WHERE node_id='00000000-0000-0000-0000-000000000005' AND run_id='00000000-0000-0000-0000-000000000004') THEN
   RAISE EXCEPTION 'node review was not bound to its evidence run';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM knowledge_relation_reviews WHERE relation_key=repeat('b',64) AND run_id='00000000-0000-0000-0000-000000000004') THEN
   RAISE EXCEPTION 'relation review was not bound to its relation run';
 END IF;
END $$;
SQL
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
UPDATE pages SET indexed_revision=revision WHERE id='00000000-0000-0000-0000-000000000012';
UPDATE knowledge_node_reviews SET run_id='00000000-0000-0000-0000-000000000007' WHERE node_id='00000000-0000-0000-0000-000000000005';
UPDATE knowledge_relation_reviews SET run_id='00000000-0000-0000-0000-000000000007' WHERE relation_key=repeat('b',64);
INSERT INTO pages (id,space_id,type,title,content,created_by,updated_by,revision,index_version,indexed_revision,indexed_content_hash)
VALUES ('00000000-0000-0000-0000-000000000016','00000000-0000-0000-0000-000000000011','note','empty indexed','{"schema":"markdown-v1","markdown":""}'::jsonb,'00000000-0000-0000-0000-000000000010','00000000-0000-0000-0000-000000000010',1,1,1,encode(sha256(convert_to('{"schema":"markdown-v1","markdown":""}'::text,'UTF8')),'hex'));
SQL
apply "apps/api/prisma/migrations/20261125190000_knowledge_integrity_repair/migration.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT indexed_revision FROM pages WHERE id='00000000-0000-0000-0000-000000000012') IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM knowledge_dirty_pages WHERE page_id='00000000-0000-0000-0000-000000000012') THEN
   RAISE EXCEPTION 'integrity repair did not restore unindexed dirty state';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM knowledge_node_reviews WHERE node_id='00000000-0000-0000-0000-000000000005' AND run_id='00000000-0000-0000-0000-000000000004')
    OR NOT EXISTS (SELECT 1 FROM knowledge_relation_reviews WHERE relation_key=repeat('b',64) AND run_id='00000000-0000-0000-0000-000000000004') THEN
   RAISE EXCEPTION 'integrity repair did not restore review run scope';
 END IF;
END $$;
SQL
printf 'PASS  1900 修正旧索引伪状态与错绑审核版本\n'
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT indexed_revision FROM pages WHERE id='00000000-0000-0000-0000-000000000016') <> 1 THEN
   RAISE EXCEPTION 'legitimate empty indexed note was cleared';
 END IF;
END $$;
SQL
printf 'PASS  1900 保留合法空笔记零 chunk 索引态\n'
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
UPDATE pages SET indexed_revision=NULL,indexed_content_hash=NULL WHERE id='00000000-0000-0000-0000-000000000016';
INSERT INTO knowledge_dirty_pages (page_id,space_id,page_revision,index_version,content_hash,reason)
VALUES ('00000000-0000-0000-0000-000000000016','00000000-0000-0000-0000-000000000011',1,1,repeat('d',64),'index_failed');
SQL
apply "apps/api/prisma/migrations/20261126200000_knowledge_empty_note_repair/migration.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT indexed_revision FROM pages WHERE id='00000000-0000-0000-0000-000000000016') <> 1
    OR EXISTS (SELECT 1 FROM knowledge_dirty_pages WHERE page_id='00000000-0000-0000-0000-000000000016') THEN
   RAISE EXCEPTION 'empty note repair did not restore clean indexed state';
 END IF;
END $$;
SQL
printf 'PASS  2000 修复旧 1900 误清的空笔记索引态\n'
apply "apps/api/prisma/migrations/20261126210000_knowledge_empty_note_reindex/migration.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT indexed_revision FROM pages WHERE id='00000000-0000-0000-0000-000000000016') IS NOT NULL THEN
   RAISE EXCEPTION 'uncertain empty note remained falsely indexed';
 END IF;
 IF NOT EXISTS (
   SELECT 1 FROM knowledge_dirty_pages d JOIN pages p ON p.id=d.page_id
    WHERE d.page_id='00000000-0000-0000-0000-000000000016'
      AND d.reason='index_failed' AND d.attempts=0 AND d.next_attempt_at IS NULL
      AND d.content_hash=encode(sha256(convert_to(p.content::text,'UTF8')),'hex')
 ) THEN
   RAISE EXCEPTION 'uncertain empty note was not queued for reindex';
 END IF;
END $$;
SQL
printf 'PASS  2100 将无法证明受害的空页退回未索引并等待重索引\n'
apply "apps/api/prisma/migrations/20261126220000_knowledge_cursor_repair/migration.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='spaces' AND column_name='curation_version' AND is_nullable='NO' AND column_default='0') THEN
   RAISE EXCEPTION 'curation_version missing or has wrong contract';
 END IF;
 IF NOT EXISTS (
   SELECT 1 FROM ingestion_jobs j JOIN pages p ON p.id=j.page_id
    WHERE p.id='00000000-0000-0000-0000-000000000016'
      AND j.kind='note' AND j.status='queued'
 ) THEN
   RAISE EXCEPTION 'uncertain empty note was not enqueued';
 END IF;
END $$;
SQL
printf 'PASS  2200 增加审核游标版本并为滞留空页补入索引任务\n'

docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
UPDATE knowledge_nodes SET created_in_run_id=NULL WHERE id='00000000-0000-0000-0000-000000000005';
INSERT INTO knowledge_node_aliases (id,node_id,alias,normalized_alias,created_in_run_id)
VALUES ('00000000-0000-0000-0000-000000000017','00000000-0000-0000-0000-000000000005','同名别名','同名别名',NULL);
INSERT INTO knowledge_nodes (id,space_id,type,name,normalized_name,sense,created_in_run_id)
VALUES ('00000000-0000-0000-0000-000000000018','00000000-0000-0000-0000-000000000002','concept','无证据孤儿','无证据孤儿','探针',NULL);
SQL
apply "apps/api/prisma/migrations/20261126230000_knowledge_lineage_repair/migration.sql"
docker exec kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF (SELECT created_in_run_id FROM knowledge_nodes WHERE id='00000000-0000-0000-0000-000000000005') <> '00000000-0000-0000-0000-000000000004'::uuid
     OR (SELECT created_in_run_id FROM knowledge_node_aliases WHERE id='00000000-0000-0000-0000-000000000017') <> '00000000-0000-0000-0000-000000000004'::uuid THEN
    RAISE EXCEPTION 'nullable lineage was not rebound to evidence run';
  END IF;
  IF EXISTS (SELECT 1 FROM knowledge_nodes WHERE id='00000000-0000-0000-0000-000000000018')
     OR EXISTS (SELECT 1 FROM knowledge_nodes WHERE created_in_run_id IS NULL)
     OR EXISTS (SELECT 1 FROM knowledge_node_aliases WHERE created_in_run_id IS NULL) THEN
    RAISE EXCEPTION 'nullable lineage repair left orphan rows';
  END IF;
END $$;
SQL
printf 'PASS  2300 重绑有证据的 NULL 来源并删除无证据孤儿\n'
apply "apps/api/prisma/migrations/20261125170000_knowledge_retry_backoff/down.sql"
docker exec kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
 IF (SELECT count(*) FROM knowledge_nodes) <> 2 THEN RAISE EXCEPTION 'dual-sense business nodes lost'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='knowledge_nodes_unique_key' AND pg_get_constraintdef(oid) LIKE '%sense%') THEN RAISE EXCEPTION 'sense identity missing'; END IF;
END $$;
SQL
printf 'PASS  双 sense 与审核历史下 down 1800→1600：数据、身份约束和最新审核保留\n'

for migration in \
  20261126230000_knowledge_lineage_repair \
  20261126220000_knowledge_cursor_repair \
  20261126210000_knowledge_empty_note_reindex \
  20261126200000_knowledge_empty_note_repair \
  20261125180000_knowledge_review_run_scope \
  20261125170000_knowledge_retry_backoff \
  20261125160000_knowledge_identity_fix \
  20261125150000_knowledge_node_identity \
  20261125140000_knowledge_cleanup \
  20261125130000_knowledge_relation_quote \
  20261125120000_knowledge_graph; do
  down "$migration"
done
verify_absent
printf 'PASS  二次 down：幂等清理通过\n'
printf 'PASS=10 FAIL=0 artifacts=%s\n' "$OUT"
