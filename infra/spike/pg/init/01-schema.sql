-- Spike A 初始化：扩展 + ACL/检索测试所需的最小子集（与 05-数据库设计.md 对齐）
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_jieba;

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email citext UNIQUE NOT NULL,
  is_system_admin boolean NOT NULL DEFAULT false
);

CREATE TABLE spaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  acl_version bigint NOT NULL DEFAULT 0
);

CREATE TABLE space_members (
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin','editor','viewer')),
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE pages (
  id uuid PRIMARY KEY,
  space_id uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES pages(id) ON DELETE RESTRICT,
  title text NOT NULL,
  index_version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz
);

CREATE TABLE page_acl (
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('viewer','editor','none')),
  PRIMARY KEY (page_id, user_id)
);

CREATE TABLE chunks (
  id uuid PRIMARY KEY,
  page_id uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  index_version integer NOT NULL DEFAULT 1,
  title text NOT NULL DEFAULT '',
  heading_path text NOT NULL DEFAULT '',
  text text NOT NULL,
  anchor jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding vector(1024),
  embed_model text,
  tsv tsvector,
  UNIQUE (page_id, ordinal, index_version)
);
CREATE INDEX chunks_page_idx ON chunks(page_id, index_version);
CREATE INDEX chunks_hnsw_idx ON chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);

CREATE FUNCTION chunks_tsv_refresh() RETURNS trigger AS $$
BEGIN
  NEW.tsv :=
    setweight(to_tsvector('jiebacfg', coalesce(NEW.title, '') || ' ' || coalesce(NEW.heading_path, '')), 'A') ||
    setweight(to_tsvector('jiebacfg', coalesce(NEW.text, '')), 'B');
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER chunks_tsv_trg BEFORE INSERT OR UPDATE OF text, title, heading_path ON chunks
  FOR EACH ROW EXECUTE FUNCTION chunks_tsv_refresh();