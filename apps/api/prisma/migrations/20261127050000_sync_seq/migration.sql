-- M2-A A.5：离线增量同步（契约 04 §5.11）。sync_seq 对现有读写加法，默认 0 即"快照内既有页"。
ALTER TABLE "spaces" ADD COLUMN "sync_seq" bigint NOT NULL DEFAULT 0;
ALTER TABLE "pages" ADD COLUMN "sync_seq" bigint NOT NULL DEFAULT 0;
CREATE INDEX "pages_sync_seq_idx" ON "pages"("space_id", "sync_seq");

-- 删除墓碑：page_id 故意不设 FK —— 硬 purge 会删掉 pages 行，墓碑须比页面活得更久（≥30 天）。
CREATE TABLE "page_tombstones" (
  "page_id" uuid PRIMARY KEY,
  "space_id" uuid NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE,
  "seq" bigint NOT NULL,
  "deleted_at" timestamptz(6) NOT NULL,
  "purge_after" timestamptz(6) NOT NULL
);
CREATE INDEX "page_tombstones_space_seq_idx" ON "page_tombstones"("space_id", "seq");
CREATE INDEX "page_tombstones_purge_idx" ON "page_tombstones"("purge_after");