CREATE TABLE "secretary_tasks" (
  "id" UUID PRIMARY KEY,
  "user_id" UUID NOT NULL,
  "parent_task_id" UUID,
  "title" VARCHAR(120) NOT NULL,
  "detail" TEXT NOT NULL DEFAULT '',
  "status" VARCHAR(16) NOT NULL DEFAULT 'inbox',
  "priority" VARCHAR(8) NOT NULL DEFAULT 'normal',
  "due_at" TIMESTAMPTZ(6),
  "source" VARCHAR(8) NOT NULL DEFAULT 'manual',
  "source_text" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "deleted_at" TIMESTAMPTZ(6),
  CONSTRAINT "secretary_tasks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
  CONSTRAINT "secretary_tasks_parent_task_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "secretary_tasks"("id") ON DELETE SET NULL,
  CONSTRAINT "secretary_tasks_status_check" CHECK ("status" IN ('inbox','planned','doing','done','cancelled')),
  CONSTRAINT "secretary_tasks_priority_check" CHECK ("priority" IN ('low','normal','high')),
  CONSTRAINT "secretary_tasks_source_check" CHECK ("source" IN ('manual','ai')),
  CONSTRAINT "secretary_tasks_title_check" CHECK (char_length(btrim("title")) BETWEEN 1 AND 120)
);
CREATE INDEX "secretary_tasks_user_id_deleted_at_status_due_at_idx"
  ON "secretary_tasks" ("user_id", "deleted_at", "status", "due_at");
CREATE INDEX "secretary_tasks_parent_task_id_idx" ON "secretary_tasks" ("parent_task_id");

CREATE TABLE "secretary_task_deps" (
  "task_id" UUID NOT NULL,
  "depends_on_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "secretary_task_deps_pkey" PRIMARY KEY ("task_id", "depends_on_id"),
  CONSTRAINT "secretary_task_deps_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "secretary_tasks"("id") ON DELETE CASCADE,
  CONSTRAINT "secretary_task_deps_depends_on_id_fkey" FOREIGN KEY ("depends_on_id") REFERENCES "secretary_tasks"("id") ON DELETE CASCADE,
  CONSTRAINT "secretary_task_deps_no_self" CHECK ("task_id" <> "depends_on_id")
);
CREATE INDEX "secretary_task_deps_depends_on_id_idx" ON "secretary_task_deps" ("depends_on_id");
