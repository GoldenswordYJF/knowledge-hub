-- C.0 / 设计 05 §6.4.1：引用生命周期（FK SET NULL + 重定位键 + 状态）
ALTER TABLE "message_citations" ALTER COLUMN "page_id" DROP NOT NULL;
ALTER TABLE "message_citations" DROP CONSTRAINT "message_citations_page_id_fkey";
ALTER TABLE "message_citations"
  ADD CONSTRAINT "message_citations_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE SET NULL;

ALTER TABLE "message_citations" ADD COLUMN "ordinal" integer;
ALTER TABLE "message_citations" ADD COLUMN "index_version" integer;
ALTER TABLE "message_citations" ADD COLUMN "status" text NOT NULL DEFAULT 'ok';
ALTER TABLE "message_citations"
  ADD CONSTRAINT "message_citations_status_check" CHECK ("status" IN ('ok','stale','page_deleted'));

CREATE INDEX "message_citations_page_idx" ON "message_citations"("page_id");