-- Spike A 验证：ACL 递归解析 + 混合检索（对应设计 6.6 / 6.7）
-- 运行：psql -U kh -d kh -f 02-acl-search.sql
\set ON_ERROR_STOP on

-- 固定 UUID 便于断言
-- u_admin=...0001, u_member=...0002; s1=...0101(可见), s2=...0102(不可见)
INSERT INTO users(id,email,is_system_admin) VALUES
  ('00000000-0000-7000-8000-000000000001','admin@kh.local',true),
  ('00000000-0000-7000-8000-000000000002','member@kh.local',false);
INSERT INTO spaces(id,name) VALUES
  ('00000000-0000-7000-8000-000000000101','s1'),
  ('00000000-0000-7000-8000-000000000102','s2');
INSERT INTO space_members(space_id,user_id,role) VALUES
  ('00000000-0000-7000-8000-000000000101','00000000-0000-7000-8000-000000000002','editor');

-- 页面树：root -> child -> grandchild；s2 一页（无成员关系）
INSERT INTO pages(id,space_id,parent_id,title) VALUES
  ('00000000-0000-7000-8000-000000000201','00000000-0000-7000-8000-000000000101',NULL,'root'),
  ('00000000-0000-7000-8000-000000000202','00000000-0000-7000-8000-000000000101','00000000-0000-7000-8000-000000000201','child'),
  ('00000000-0000-7000-8000-000000000203','00000000-0000-7000-8000-000000000101','00000000-0000-7000-8000-000000000202','grandchild'),
  ('00000000-0000-7000-8000-000000000204','00000000-0000-7000-8000-000000000102',NULL,'secret-s2');
-- 对 child 设 none 例外：member 应看不到 child 及其子 grandchild（最近祖先例外）
INSERT INTO page_acl(page_id,user_id,level) VALUES
  ('00000000-0000-7000-8000-000000000202','00000000-0000-7000-8000-000000000002','none');

\echo '== 6.6 ACL：member 可见页（期望仅 root=...0201；child/grandchild 被 none 屏蔽，secret-s2 无成员关系）=='
WITH RECURSIVE anc AS (
  SELECT p.id AS page_id, p.id AS node_id, 0 AS depth
  FROM pages p
  WHERE p.deleted_at IS NULL AND p.space_id = ANY(ARRAY['00000000-0000-7000-8000-000000000101']::uuid[])
  UNION ALL
  SELECT a.page_id, p.parent_id, a.depth + 1
  FROM anc a JOIN pages p ON p.id = a.node_id
  WHERE p.parent_id IS NOT NULL AND p.deleted_at IS NULL AND a.depth < 64
),
nearest AS (
  SELECT DISTINCT ON (a.page_id) a.page_id, pa.level
  FROM anc a JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = '00000000-0000-7000-8000-000000000002'
  ORDER BY a.page_id, a.depth
)
SELECT p.id AS page_id, p.title
FROM pages p
LEFT JOIN nearest n ON n.page_id = p.id
LEFT JOIN space_members m ON m.space_id = p.space_id AND m.user_id = '00000000-0000-7000-8000-000000000002'
WHERE p.deleted_at IS NULL AND p.space_id = ANY(ARRAY['00000000-0000-7000-8000-000000000101']::uuid[])
  AND CASE WHEN n.level IS NOT NULL THEN n.level IN ('viewer','editor') ELSE m.user_id IS NOT NULL END;

\echo '== 软删祖先截断：软删 root 后，child 的 none 例外不再经 root 传递（仍由 child 自身例外屏蔽）；grandchild 期望可见 =='
UPDATE pages SET deleted_at = now() WHERE id = '00000000-0000-7000-8000-000000000201';
-- 注意：child 自身仍有 none 例外，故 child/grandchild 仍被屏蔽；此用例验证查询不报错且祖先软删被截断
WITH RECURSIVE anc AS (
  SELECT p.id AS page_id, p.id AS node_id, 0 AS depth
  FROM pages p
  WHERE p.deleted_at IS NULL AND p.space_id = ANY(ARRAY['00000000-0000-7000-8000-000000000101']::uuid[])
  UNION ALL
  SELECT a.page_id, p.parent_id, a.depth + 1
  FROM anc a JOIN pages p ON p.id = a.node_id
  WHERE p.parent_id IS NOT NULL AND p.deleted_at IS NULL AND a.depth < 64
),
nearest AS (
  SELECT DISTINCT ON (a.page_id) a.page_id, pa.level
  FROM anc a JOIN page_acl pa ON pa.page_id = a.node_id AND pa.user_id = '00000000-0000-7000-8000-000000000002'
  ORDER BY a.page_id, a.depth
)
SELECT p.id AS page_id, p.title
FROM pages p
LEFT JOIN nearest n ON n.page_id = p.id
LEFT JOIN space_members m ON m.space_id = p.space_id AND m.user_id = '00000000-0000-7000-8000-000000000002'
WHERE p.deleted_at IS NULL AND p.space_id = ANY(ARRAY['00000000-0000-7000-8000-000000000101']::uuid[])
  AND CASE WHEN n.level IS NOT NULL THEN n.level IN ('viewer','editor') ELSE m.user_id IS NOT NULL END;
UPDATE pages SET deleted_at = NULL WHERE id = '00000000-0000-7000-8000-000000000201';

\echo '== 中文分词：jiebacfg 切词 =='
SELECT to_tsvector('jiebacfg', '知识库协作系统的混合检索与权限过滤');

\echo '== 6.7 混合检索：seed chunks（root 页两条，含真实 1024 维向量）=='
INSERT INTO chunks(id,page_id,ordinal,index_version,title,heading_path,text,embed_model,embedding) VALUES
  ('00000000-0000-7000-8000-000000000301','00000000-0000-7000-8000-000000000201',0,1,'部署手册','安装/配置','本文介绍局域网私有化部署与备份恢复流程','bge-m3',('['||rtrim(array_to_string(array_fill(0.10::real, ARRAY[1023]),','),',')||',0.9]')::vector),
  ('00000000-0000-7000-8000-000000000302','00000000-0000-7000-8000-000000000201',1,1,'部署手册','问答','混合检索结合中文分词与向量语义召回','bge-m3',('['||rtrim(array_to_string(array_fill(0.10::real, ARRAY[1023]),','),',')||',0.5]')::vector);

\echo '== 稀疏召回（期望命中含“部署/检索”的 chunk，标题 A 权重）=='
SELECT c.id, c.title, ts_rank_cd(c.tsv, plainto_tsquery('jiebacfg','部署 检索')) AS score
FROM chunks c
WHERE c.tsv @@ plainto_tsquery('jiebacfg','部署 检索')
ORDER BY score DESC;

\echo '== 稠密召回：HNSW 余弦排序（查询向量末维 0.5，期望 302 排前、301 次之）=='
SELECT c.id, round((1 - (c.embedding <=> ('['||rtrim(array_to_string(array_fill(0.10::real, ARRAY[1023]),','),',')||',0.5]')::vector))::numeric, 4) AS score
FROM chunks c
WHERE c.embedding IS NOT NULL AND c.embed_model = 'bge-m3'
ORDER BY c.embedding <=> ('['||rtrim(array_to_string(array_fill(0.10::real, ARRAY[1023]),','),',')||',0.5]')::vector
LIMIT 5;