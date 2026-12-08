import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { SearchService } from "../apps/api/src/search/search.service";

async function main() {
  const url = process.env.DATABASE_URL ?? "";
  const db = new URL(url).pathname.replace(/^\//, "");
  assert.ok(db.startsWith("kh_s"), "BM25 probe requires an isolated kh_s* database");
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const service = new SearchService({} as any, {} as any, {} as any);
  const ids = {
    a: "00000000-0000-4000-8000-00000000000a",
    b: "00000000-0000-4000-8000-00000000000b",
    c: "00000000-0000-4000-8000-00000000000c",
  };
  const checks: string[] = [];
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("CREATE TEMP TABLE pages (id uuid PRIMARY KEY, index_version integer, deleted_at timestamptz, type text, created_at timestamptz, space_id uuid, title text, updated_at timestamptz) ON COMMIT DROP");
      await tx.$executeRawUnsafe("CREATE TEMP TABLE chunks (id uuid PRIMARY KEY, page_id uuid, ordinal integer, index_version integer, text text, title text, heading_path text, anchor jsonb, token_count integer, tsv tsvector) ON COMMIT DROP");
      await tx.$executeRawUnsafe("CREATE TEMP TABLE visible (page_id uuid PRIMARY KEY) ON COMMIT DROP");
      await tx.$executeRawUnsafe("CREATE TEMP TABLE search_bm25_terms (term text NOT NULL, chunk_id uuid NOT NULL REFERENCES chunks(id) ON DELETE CASCADE, tf integer NOT NULL, PRIMARY KEY (term, chunk_id)) ON COMMIT DROP");
      await tx.$executeRawUnsafe("CREATE FUNCTION pg_temp.chunks_tsv_probe_refresh() RETURNS trigger AS $$ BEGIN NEW.tsv := setweight(to_tsvector('jiebacfg', coalesce(NEW.title, '') || ' ' || coalesce(NEW.heading_path, '')), 'A') || setweight(to_tsvector('jiebacfg', coalesce(NEW.text, '')), 'B'); RETURN NEW; END $$ LANGUAGE plpgsql");
      await tx.$executeRawUnsafe("CREATE TRIGGER chunks_tsv_probe_trg BEFORE INSERT OR UPDATE OF text, title, heading_path ON chunks FOR EACH ROW EXECUTE FUNCTION pg_temp.chunks_tsv_probe_refresh()");
      await tx.$executeRawUnsafe("CREATE FUNCTION pg_temp.chunks_bm25_terms_probe_refresh() RETURNS trigger AS $$ BEGIN DELETE FROM search_bm25_terms WHERE chunk_id = NEW.id; INSERT INTO search_bm25_terms (term, chunk_id, tf) SELECT u.lexeme, NEW.id, (SELECT count(*) FROM generate_subscripts(u.positions, 1) AS pos WHERE u.weights[pos] = 'B')::integer FROM unnest(NEW.tsv) AS u WHERE 'B' = ANY(u.weights) AND btrim(u.lexeme) <> '' GROUP BY u.lexeme, u.positions, u.weights; RETURN NEW; END $$ LANGUAGE plpgsql");
      await tx.$executeRawUnsafe("CREATE TRIGGER chunks_bm25_terms_probe_trg AFTER INSERT OR DELETE OR UPDATE OF text, title, heading_path ON chunks FOR EACH ROW EXECUTE FUNCTION pg_temp.chunks_bm25_terms_probe_refresh()");
      for (const [key, text, length] of [["a", "alpha alpha", 3], ["b", "alpha", 9], ["c", "beta", 3]] as const) {
        await tx.$executeRaw`INSERT INTO pages (id, index_version, type, created_at, space_id, title, updated_at) VALUES (${ids[key]}::uuid, 1, 'md', now(), ${ids[key]}::uuid, ${text}, now())`;
        await tx.$executeRaw`INSERT INTO chunks (id, page_id, ordinal, index_version, text, anchor, token_count, tsv) VALUES (${ids[key]}::uuid, ${ids[key]}::uuid, 0, 1, ${text}, '{}', ${length}, setweight(to_tsvector('jiebacfg', ${text}), 'B'))`;
        await tx.$executeRaw`INSERT INTO visible (page_id) VALUES (${ids[key]}::uuid)`;
      }
      const filters = { types: [], kinds: [] };
      const ranked = await (service as any).bm25Pass(tx, "alpha", filters);
      const idf = Math.log(1 + (3 - 2 + 0.5) / (2 + 0.5));
      const scoreA = idf * (2 * 2.2) / (2 + 1.2 * (0.25 + 0.75 * 3 / 5));
      const scoreB = idf * (1 * 2.2) / (1 + 1.2 * (0.25 + 0.75 * 9 / 5));
      assert.deepEqual(ranked.rows.map((row: any) => row.page_id), [ids.a, ids.b]);
      assert.ok(Math.abs(ranked.rows[0].score - scoreA) < 1e-9);
      assert.ok(Math.abs(ranked.rows[1].score - scoreB) < 1e-9);
      assert.equal(ranked.strictHits, 2);
      checks.push("R-656 bm25_standard_idf_tf_length_saturation");

      const fallback = await (service as any).bm25Pass(tx, "alpha beta", filters);
      assert.equal(fallback.strictHits, 0);
      assert.equal(fallback.rows.length, 3);
      checks.push("R-657 bm25_or_fallback_when_strict_zero");

      await tx.$executeRaw`DELETE FROM visible WHERE page_id = ${ids.b}::uuid`;
      const acl = await (service as any).bm25Pass(tx, "alpha", filters);
      assert.deepEqual(acl.rows.map((row: any) => row.page_id), [ids.a]);
      assert.ok(Math.abs(acl.rows[0].score - scoreA) < 1e-9);
      checks.push("R-658 bm25_acl_filters_results_not_global_idf");

      await tx.$executeRaw`UPDATE chunks SET text = 'alpha alpha alpha' WHERE id = ${ids.b}::uuid`;
      const postings = await tx.$queryRaw<Array<{ term: string; tf: number }>>`SELECT term, tf FROM search_bm25_terms WHERE chunk_id = ${ids.b}::uuid`;
      assert.deepEqual(postings, [{ term: "alpha", tf: 3 }]);
      checks.push("R-659 bm25_posting_trigger_update");

      await tx.$executeRaw`UPDATE pages SET deleted_at = now() WHERE id = ${ids.b}::uuid`;
      const deletedDf = await tx.$queryRaw<Array<{ df: number }>>`SELECT count(*)::int AS df FROM search_bm25_terms t JOIN chunks c ON c.id = t.chunk_id JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version WHERE t.term = 'alpha' AND p.deleted_at IS NULL`;
      assert.equal(deletedDf[0]!.df, 1);
      await tx.$executeRaw`UPDATE pages SET deleted_at = NULL WHERE id = ${ids.b}::uuid`;
      checks.push("R-660 bm25_df_excludes_deleted_page_versions");

      await tx.$executeRaw`UPDATE chunks SET index_version = 2 WHERE id = ${ids.b}::uuid`;
      const staleDf = await tx.$queryRaw<Array<{ df: number }>>`SELECT count(*)::int AS df FROM search_bm25_terms t JOIN chunks c ON c.id = t.chunk_id JOIN pages p ON p.id = c.page_id AND p.index_version = c.index_version WHERE t.term = 'alpha' AND p.deleted_at IS NULL`;
      assert.equal(staleDf[0]!.df, 1);
      await tx.$executeRaw`UPDATE chunks SET index_version = 1 WHERE id = ${ids.b}::uuid`;
      checks.push("R-661 bm25_df_excludes_stale_versions");

      await tx.$executeRaw`DELETE FROM chunks WHERE id = ${ids.b}::uuid`;
      const remaining = await tx.$queryRaw<Array<{ chunk_id: string }>>`SELECT chunk_id FROM search_bm25_terms WHERE chunk_id = ${ids.b}::uuid`;
      assert.equal(remaining.length, 0);
      checks.push("R-662 bm25_posting_cascade_delete");

      const tenTerms = Array.from({ length: 9 }, (_, i) => `term0${i}`).join(" ");
      await tx.$executeRaw`UPDATE chunks SET text = ${`alpha ${tenTerms}`} WHERE id = ${ids.a}::uuid`;
      const overCap = await (service as any).bm25Pass(tx, `alpha ${tenTerms} missingzz`, filters);
      assert.equal(overCap.strictHits, 0);
      assert.ok(overCap.rows.some((row: any) => row.page_id === ids.a));
      checks.push("R-663 bm25_strict_match_checks_terms_beyond_scoring_cap");

      await tx.$executeRaw`UPDATE chunks SET text = 'zzoutside' WHERE id = ${ids.c}::uuid`;
      const outsideCap = await (service as any).bm25Pass(tx, `alpha ${tenTerms} zzoutside missingzz`, filters);
      assert.equal(outsideCap.strictHits, 0);
      assert.ok(outsideCap.rows.some((row: any) => row.page_id === ids.c));
      checks.push("R-664 bm25_fallback_recalls_terms_beyond_scoring_cap");
    }, { timeout: 15_000 });
  } finally {
    await prisma.$disconnect();
  }
  console.log(JSON.stringify({ passed: checks.length, total: checks.length, checks }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
