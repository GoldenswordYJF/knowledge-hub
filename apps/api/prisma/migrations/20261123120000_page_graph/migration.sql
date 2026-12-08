-- 知识图谱：页级向量（chunk 质心 + 主题关键词）与页面边（引用/语义/主题）。
-- 边是全局存储，读取时按 ACL 可见集合裁剪；删除页面由外键级联清理。
CREATE TABLE "page_vectors" (
    "page_id" uuid NOT NULL,
    "index_version" integer NOT NULL,
    "embed_model" text NOT NULL,
    "embedding" vector(1024) NOT NULL,
    "keywords" text[] NOT NULL DEFAULT '{}',
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "page_vectors_pkey" PRIMARY KEY ("page_id")
);

CREATE TABLE "page_edges" (
    "id" uuid NOT NULL,
    "src_page_id" uuid NOT NULL,
    "dst_page_id" uuid NOT NULL,
    "kind" text NOT NULL,
    "weight" double precision NOT NULL,
    "evidence" jsonb NOT NULL DEFAULT '{}'::jsonb,
    "computed_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "page_edges_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "page_edges_no_self" CHECK ("src_page_id" <> "dst_page_id"),
    CONSTRAINT "page_edges_kind_check" CHECK ("kind" IN ('link', 'semantic', 'topic')),
    CONSTRAINT "page_edges_uniq" UNIQUE ("src_page_id", "dst_page_id", "kind")
);

CREATE INDEX "page_edges_src_idx" ON "page_edges" ("src_page_id");
CREATE INDEX "page_edges_dst_idx" ON "page_edges" ("dst_page_id");

ALTER TABLE "page_vectors" ADD CONSTRAINT "page_vectors_page_id_fkey"
    FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "page_edges" ADD CONSTRAINT "page_edges_src_page_id_fkey"
    FOREIGN KEY ("src_page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "page_edges" ADD CONSTRAINT "page_edges_dst_page_id_fkey"
    FOREIGN KEY ("dst_page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;