#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DB="kh_kg_reliability_$$"
cleanup() {
  docker exec kh-pg dropdb -U kh --if-exists "$DB" >/dev/null 2>&1 || true
  rm -f "$ROOT/var/tmp/kg-reliability-schema-$$.sql"
}
trap cleanup EXIT
mkdir -p "$ROOT/var/tmp"

docker exec kh-pg createdb -U kh "$DB"
docker exec kh-pg pg_dump -U kh -d kh --schema-only > "$ROOT/var/tmp/kg-reliability-schema-$$.sql"
docker exec -i kh-pg psql -q -U kh -d "$DB" -v ON_ERROR_STOP=1 -f - < "$ROOT/var/tmp/kg-reliability-schema-$$.sql"
cd "$ROOT"
DATABASE_URL="postgresql://kh:change_me_pg@localhost:5432/$DB" \
KH_KNOWLEDGE_MAX_ATTEMPTS=2 KH_KNOWLEDGE_RETAIN_RUNS=20 \
pnpm --filter @kh/api exec tsx ../../tools/probe-knowledge-reliability.mts
