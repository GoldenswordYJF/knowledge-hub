CREATE TABLE "search_bm25_terms" (
  "term" text NOT NULL,
  "chunk_id" uuid NOT NULL REFERENCES "chunks"("id") ON DELETE CASCADE,
  "tf" integer NOT NULL CHECK ("tf" > 0),
  PRIMARY KEY ("term", "chunk_id")
);

CREATE INDEX "search_bm25_terms_chunk_idx" ON "search_bm25_terms"("chunk_id");

CREATE FUNCTION "chunks_bm25_terms_refresh"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  DELETE FROM "search_bm25_terms" WHERE "chunk_id" = NEW."id";
  INSERT INTO "search_bm25_terms" ("term", "chunk_id", "tf")
  SELECT u.lexeme, NEW."id", (
    SELECT count(*) FROM generate_subscripts(u.positions, 1) AS pos
    WHERE u.weights[pos] = 'B'
  )::integer
  FROM unnest(NEW.tsv) AS u
  WHERE 'B' = ANY(u.weights) AND btrim(u.lexeme) <> ''
  GROUP BY u.lexeme, u.positions, u.weights;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "chunks_bm25_terms_trg"
AFTER INSERT OR DELETE OR UPDATE OF "text", "title", "heading_path" ON "chunks"
FOR EACH ROW EXECUTE FUNCTION "chunks_bm25_terms_refresh"();

INSERT INTO "search_bm25_terms" ("term", "chunk_id", "tf")
SELECT u.lexeme, c.id, (
  SELECT count(*) FROM generate_subscripts(u.positions, 1) AS pos
  WHERE u.weights[pos] = 'B'
)::integer
FROM chunks c
CROSS JOIN LATERAL unnest(c.tsv) AS u
WHERE 'B' = ANY(u.weights) AND btrim(u.lexeme) <> ''
GROUP BY u.lexeme, c.id, u.positions, u.weights
ON CONFLICT ("term", "chunk_id") DO NOTHING;
