BEGIN;

-- ============ 纯图页 OCR：对象级识别文本存储 ============
-- 图内文字属于**对象**（objects 按 sha256 内容寻址），不属于页面：同一张图被两个 webclip 引用时
-- 只该识别一次；页面正文里塞满识别文本又会让每次编辑都重算 content_hash / 索引版本。
-- 因此结果单独落 object_ocr，索引时按页连接取用（indexing 的 draftsFor 之后续排 ordinal 追加块）。
-- 主键含 engine：换识别器（模型或预处理口径）时旧行不删，新 engine 自然算未识别，可灰度对比。
CREATE TABLE "object_ocr" (
  "object_id" uuid NOT NULL,
  "engine" text NOT NULL,
  "text" text NOT NULL DEFAULT '',
  "chars" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL,
  "note" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "object_ocr_pkey" PRIMARY KEY ("object_id","engine"),
  CONSTRAINT "object_ocr_status_check" CHECK ("status" IN ('ok','empty','error')),
  CONSTRAINT "object_ocr_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "objects"("id") ON DELETE CASCADE
);

-- 反查「这页有哪些图已识别」走 page_objects → object_ocr 的连接，不需要额外索引；
-- 但「按 engine/status 统计识别覆盖率」是运维入口，留一条窄索引。
CREATE INDEX "object_ocr_engine_status_idx" ON "object_ocr" ("engine","status");

COMMIT;
