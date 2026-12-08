#!/usr/bin/env bash
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh

SPACE_ID="${1:-01a212e3-dd5c-7be0-8a20-f89bb4c0ee55}"
RUNS="${KG_PERF_RUNS:-30}"
OUT="${KG_PERF_OUT:-var/regression-kg-20261125/kg-api-latency.csv}"
probe_login || exit 1
mkdir -p "$(dirname "$OUT")"
TMP=$(mktemp)
: > "$OUT"
for _ in $(seq 1 "$RUNS"); do
  curl -sS -o "$TMP" -w '%{http_code},%{time_total},%{size_download}\n' -b "$KH_JAR" \
    "$KH_BASE/knowledge/spaces/$SPACE_ID/graph?limit=120" >> "$OUT"
done
python3 - "$OUT" "$TMP" <<'PY'
import csv
import json
import statistics
import sys

rows = list(csv.reader(open(sys.argv[1], encoding="utf-8")))
if not rows or any(row[0] != "200" for row in rows):
    raise SystemExit(f"non-200 responses: {rows[:3]}")
payload = json.load(open(sys.argv[2], encoding="utf-8"))
if not isinstance(payload.get("nodes"), list) or not isinstance(payload.get("edges"), list):
    raise SystemExit(f"unexpected graph payload: {payload}")
times = sorted(float(row[1]) for row in rows)
sizes = [int(row[2]) for row in rows]
p95 = times[min(len(times) - 1, int(len(times) * 0.95))]
print(f"requests={len(times)} nodes={len(payload['nodes'])} edges={len(payload['edges'])} p50={statistics.median(times):.4f}s p95={p95:.4f}s max={max(times):.4f}s bytes={min(sizes)}..{max(sizes)}")
PY
rc=$?
rm -f "$TMP" "$KH_JAR"
exit "$rc"
