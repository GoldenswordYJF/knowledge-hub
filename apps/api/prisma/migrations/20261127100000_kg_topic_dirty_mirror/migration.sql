BEGIN;

-- ============ K3-1 脏页镜像 ============
-- 话题层的脏页来源与知识层完全同源（正文变更 / 索引失败 / ACL 变更 / 页面增删），
-- 但 10 个写入点分散在 indexing / knowledge / acl / pages 四个服务里。
-- 逐个加点会让「谁忘了加」变成静默漏抽，因此用触发器把 knowledge_dirty_pages 的
-- **指纹推进**镜像到 kg_topic_dirty_pages：只有 (revision, index_version, content_hash) 变了才重置，
-- 同指纹重复标记（知识层退避重试）不冲掉话题层自己的 attempts/next_attempt_at。
CREATE OR REPLACE FUNCTION kg_topic_dirty_mirror() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND (OLD.page_revision, OLD.index_version, OLD.content_hash)
                             IS DISTINCT FROM (NEW.page_revision, NEW.index_version, NEW.content_hash)) THEN
    INSERT INTO kg_topic_dirty_pages
      (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
    VALUES
      (NEW.page_id, NEW.space_id, NEW.page_revision, NEW.index_version, NEW.content_hash, NEW.reason, 0, NULL, now())
    ON CONFLICT (page_id) DO UPDATE SET
      space_id = EXCLUDED.space_id,
      page_revision = EXCLUDED.page_revision,
      index_version = EXCLUDED.index_version,
      content_hash = EXCLUDED.content_hash,
      reason = EXCLUDED.reason,
      attempts = 0,
      next_attempt_at = NULL,
      dirty_at = now();
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS kg_topic_dirty_mirror_ins ON knowledge_dirty_pages;
CREATE TRIGGER kg_topic_dirty_mirror_ins
  AFTER INSERT ON knowledge_dirty_pages
  FOR EACH ROW EXECUTE FUNCTION kg_topic_dirty_mirror();

-- 只订阅指纹列：知识层复位 attempts（同指纹重试）的 UPDATE 不带这些列，不会误触发。
DROP TRIGGER IF EXISTS kg_topic_dirty_mirror_upd ON knowledge_dirty_pages;
CREATE TRIGGER kg_topic_dirty_mirror_upd
  AFTER UPDATE OF page_revision, index_version, content_hash ON knowledge_dirty_pages
  FOR EACH ROW EXECUTE FUNCTION kg_topic_dirty_mirror();

-- 存量补齐：当前仍挂在知识层的脏页同样欠一次话题抽取。
INSERT INTO kg_topic_dirty_pages
  (page_id, space_id, page_revision, index_version, content_hash, reason, attempts, next_attempt_at, dirty_at)
SELECT d.page_id, d.space_id, d.page_revision, d.index_version, d.content_hash, d.reason, 0, NULL, now()
  FROM knowledge_dirty_pages d
ON CONFLICT (page_id) DO NOTHING;

-- ============ K3-2 合并否决留痕 ============
-- 边每轮全量重算，人工「不合并」必须落库，否则下一轮又提出同一对（否决方 = 被建议方，记对端 id）。
ALTER TABLE kg_topics ADD COLUMN IF NOT EXISTS merge_rejected jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE kg_topics DROP CONSTRAINT IF EXISTS kg_topics_merge_rejected_check;
ALTER TABLE kg_topics ADD CONSTRAINT kg_topics_merge_rejected_check CHECK (jsonb_typeof(merge_rejected) = 'array');

COMMIT;
