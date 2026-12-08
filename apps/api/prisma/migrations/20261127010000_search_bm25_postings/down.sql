-- Set SEARCH_SPARSE_ALGO=ts_rank and restart every API instance before applying.
DROP TRIGGER IF EXISTS "chunks_bm25_terms_trg" ON "chunks";
DROP FUNCTION IF EXISTS "chunks_bm25_terms_refresh"();
DROP TABLE IF EXISTS "search_bm25_terms";
