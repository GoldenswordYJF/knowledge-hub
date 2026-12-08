BEGIN;

-- ============ K1-1 文档层分层边（A 版）============
-- tier 语义：candidate=一跳算出的候选（未定级，默认隐藏）；direct/cross_level/indirect=K4 依 L1 共享话题正式定级。
-- 既有 163 行（semantic 161 + topic 2，实测无 link）全部回填 candidate，K1 不做任何定级。
ALTER TABLE page_edges ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'candidate';
ALTER TABLE page_edges ADD COLUMN IF NOT EXISTS via text[] NOT NULL DEFAULT '{}';
ALTER TABLE page_edges DROP CONSTRAINT IF EXISTS page_edges_tier_check;
ALTER TABLE page_edges ADD CONSTRAINT page_edges_tier_check
  CHECK (tier IN ('candidate','direct','cross_level','indirect'));
UPDATE page_edges SET tier = 'candidate' WHERE tier IS NULL OR tier = 'candidate';
CREATE INDEX IF NOT EXISTS page_edges_tier_idx ON page_edges(tier, kind);

-- ============ K1-2 L1 话题节点 ============
CREATE TABLE IF NOT EXISTS kg_topics (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  normalized_name text NOT NULL,
  level text NOT NULL,
  kind text NOT NULL DEFAULT 'concept',
  description text NOT NULL DEFAULT '',
  aliases text[] NOT NULL DEFAULT '{}',
  doc_count integer NOT NULL DEFAULT 0,
  embed_model text,
  embedding vector(1024),
  status text NOT NULL DEFAULT 'active',
  merged_into uuid REFERENCES kg_topics(id) ON DELETE SET NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT kg_topics_level_check CHECK (level IN ('需求','方案','实现','器件','参数')),
  CONSTRAINT kg_topics_status_check CHECK (status IN ('active','merged','archived')),
  CONSTRAINT kg_topics_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT kg_topics_normalized_check CHECK (btrim(normalized_name) <> ''),
  CONSTRAINT kg_topics_doc_count_check CHECK (doc_count >= 0),
  CONSTRAINT kg_topics_no_self_merge CHECK (merged_into IS NULL OR merged_into <> id),
  CONSTRAINT kg_topics_merged_status_check CHECK (status <> 'merged' OR merged_into IS NOT NULL)
);
-- 同名只允许一个 active；merged/archived 保留历史行以便 unmerge（回指即可）。
CREATE UNIQUE INDEX IF NOT EXISTS kg_topics_unique_active_idx
  ON kg_topics(space_id, normalized_name, level) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS kg_topics_space_idx ON kg_topics(space_id, status, doc_count DESC);
CREATE INDEX IF NOT EXISTS kg_topics_merged_idx ON kg_topics(merged_into) WHERE merged_into IS NOT NULL;

-- ============ K1-3 话题↔文档（含 chunk 指针，可复算）============
CREATE TABLE IF NOT EXISTS kg_topic_docs (
  topic_id uuid NOT NULL REFERENCES kg_topics(id) ON DELETE CASCADE,
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  core boolean NOT NULL DEFAULT false,
  mentions integer NOT NULL DEFAULT 1,
  chunk_ids uuid[] NOT NULL DEFAULT '{}',
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (topic_id, page_id),
  CONSTRAINT kg_topic_docs_mentions_check CHECK (mentions >= 1)
);
CREATE INDEX IF NOT EXISTS kg_topic_docs_page_idx ON kg_topic_docs(page_id);
CREATE INDEX IF NOT EXISTS kg_topic_docs_core_idx ON kg_topic_docs(page_id) WHERE core;
CREATE INDEX IF NOT EXISTS kg_topic_docs_chunks_idx ON kg_topic_docs USING gin (chunk_ids);

-- ============ K1-4 话题边（边级可见性靠 support_docs，不靠话题自身）============
CREATE TABLE IF NOT EXISTS kg_topic_edges (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  src_topic_id uuid NOT NULL REFERENCES kg_topics(id) ON DELETE CASCADE,
  dst_topic_id uuid NOT NULL REFERENCES kg_topics(id) ON DELETE CASCADE,
  kind text NOT NULL,
  weight double precision NOT NULL,
  via text[] NOT NULL DEFAULT '{}',
  support_docs uuid[] NOT NULL DEFAULT '{}',
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  computed_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT kg_topic_edges_kind_check CHECK (kind IN ('cooccur','normalized','link')),
  CONSTRAINT kg_topic_edges_no_self CHECK (src_topic_id <> dst_topic_id),
  CONSTRAINT kg_topic_edges_weight_check CHECK (weight >= 0),
  CONSTRAINT kg_topic_edges_evidence_check CHECK (jsonb_typeof(evidence) = 'object')
);
CREATE UNIQUE INDEX IF NOT EXISTS kg_topic_edges_uniq_idx
  ON kg_topic_edges(space_id, src_topic_id, dst_topic_id, kind);
CREATE INDEX IF NOT EXISTS kg_topic_edges_src_idx ON kg_topic_edges(src_topic_id);
CREATE INDEX IF NOT EXISTS kg_topic_edges_dst_idx ON kg_topic_edges(dst_topic_id);
-- 边级 ACL：`EXISTS (SELECT 1 FROM unnest(e.support_docs) d WHERE d IN (SELECT id FROM visible))`
CREATE INDEX IF NOT EXISTS kg_topic_edges_support_idx ON kg_topic_edges USING gin (support_docs);

-- ============ K1-5 话题层脏页（与 knowledge_dirty_pages 同构，按空间级派发）============
CREATE TABLE IF NOT EXISTS kg_topic_dirty_pages (
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  page_revision integer NOT NULL,
  index_version integer NOT NULL,
  content_hash character(64) NOT NULL,
  reason text NOT NULL,
  dirty_at timestamptz(6) NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz(6),
  PRIMARY KEY (page_id),
  CONSTRAINT kg_topic_dirty_pages_attempts_check CHECK (attempts >= 0)
);
CREATE INDEX IF NOT EXISTS kg_topic_dirty_pages_due_idx
  ON kg_topic_dirty_pages(space_id, attempts, next_attempt_at, dirty_at);
CREATE INDEX IF NOT EXISTS kg_topic_dirty_pages_space_idx
  ON kg_topic_dirty_pages(space_id, dirty_at, page_id);

COMMIT;
