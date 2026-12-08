#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
source ./probe-lib.sh
KH_BASE="${KH_BASE:-http://127.0.0.1:4000}"
page_id="${1:?usage: probe-ai-diagram-live.sh PAGE_ID}"
probe_login
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsS -b "$KH_JAR" "$KH_BASE/pages/$page_id" > "$work/page.json"
python3 - "$page_id" "$work/page.json" "$work/generate-request.json" <<'PY'
import json,sys
page=json.load(open(sys.argv[2],encoding='utf-8'))
json.dump({'pageId':sys.argv[1],'revision':page['revision'],'prompt':'画一个简单的三段式流程图：输入、处理、输出，使用中文标签和清晰箭头，浅色背景，1200x700'},open(sys.argv[3],'w',encoding='utf-8'),ensure_ascii=False)
PY
curl --fail-with-body -sS -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" --data-binary "@$work/generate-request.json" "$KH_BASE/ai/document-diagram" > "$work/generate.json"
python3 - "$work/generate.json" "$work/diagram.svg" <<'PY'
import json,sys
raw=open(sys.argv[1],encoding='utf-8').read()
try: data=json.loads(raw)
except Exception: raise SystemExit('generate returned non-JSON: '+raw[:300])
assert data.get('svg','').rstrip().endswith('</svg>'), data
assert '<script' not in data['svg'].lower()
open(sys.argv[2],'w',encoding='utf-8').write(data['svg'])
print('PASS R-689 real_model_svg_generated model='+str(data.get('model'))+' bytes='+str(len(data['svg'].encode())))
PY
python3 - "$page_id" "$work/page.json" "$work/diagram.svg" "$work/store.json" <<'PY'
import json,sys
page=json.load(open(sys.argv[2],encoding='utf-8')); svg=open(sys.argv[3],encoding='utf-8').read()
json.dump({'pageId':sys.argv[1],'revision':page['revision'],'svg':svg},open(sys.argv[4],'w',encoding='utf-8'),ensure_ascii=False)
PY
curl -fsS -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" --data-binary "@$work/store.json" "$KH_BASE/ai/document-diagram/object" > "$work/object.json"
python3 - "$work/object.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1],encoding='utf-8'))
assert x.get('objectId') and x.get('url','').startswith('/pages/') and x.get('bytes',0)>0,x
open(sys.argv[1]+'.url','w').write(x['url'])
print('PASS R-690 sanitized_svg_object_stored bytes='+str(x['bytes']))
PY
url="$(cat "$work/object.json.url")"
curl -fsS -D "$work/headers" -b "$KH_JAR" "$KH_BASE$url" -o "$work/preview.svg"
python3 - "$work/headers" "$work/preview.svg" "$url" <<'PY'
import sys
h=open(sys.argv[1],encoding='utf-8').read().lower(); svg=open(sys.argv[2],encoding='utf-8').read(); url=sys.argv[3]
assert 'x-content-type-options: nosniff' in h,h
assert "content-security-policy: sandbox; default-src 'none'; style-src 'unsafe-inline'" in h,h
assert svg.rstrip().endswith('</svg>')
print('PASS R-691 svg_preview_csp_nosniff url='+url)
PY
status="$(curl -sS -o /dev/null -w '%{http_code}' "$KH_BASE$url")"
case "$status" in 401|403) ;; *) echo "anonymous preview unexpectedly $status" >&2; exit 1;; esac
echo 'PASS R-692 anonymous_svg_preview_denied'
