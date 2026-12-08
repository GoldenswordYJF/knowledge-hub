#!/usr/bin/env bash
# 纯图页 OCR 扩量：把所有还有未识别正文图的 webclip 页逐页重建一遍（内联识别腿）。
# 幂等：每轮重新按 object_ocr 覆盖率算待处理页，已识别的对象不会重烧（object_ocr 按对象+引擎去重）。
# 用法：bash tools/ocr-expand-webclips.sh [最多页数]
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
LIMIT="${1:-50}"
ENGINE='rapidocr-1.3.24-inline'
sql() { docker exec -i kh-pg psql -U kh -d kh -q -tA -F'|' -c "$1" 2>&1 | tr -d '\r'; }

probe_login || exit 1
trap 'rm -f "$KH_JAR"' EXIT

todo() {
  sql "SELECT p.id FROM pages p
    JOIN page_objects po ON po.page_id=p.id AND po.role='attachment'
    JOIN objects o ON o.id=po.object_id AND o.mime LIKE 'image/%'
    LEFT JOIN object_ocr oo ON oo.object_id=o.id AND oo.engine='$ENGINE'
    WHERE p.deleted_at IS NULL AND p.type='webclip' AND oo.object_id IS NULL
    GROUP BY p.id ORDER BY count(*) DESC"
}

stat() {
  sql "SELECT count(DISTINCT p.id), count(o.id), count(oo.object_id)
    FROM pages p
    JOIN page_objects po ON po.page_id=p.id AND po.role='attachment'
    JOIN objects o ON o.id=po.object_id AND o.mime LIKE 'image/%'
    LEFT JOIN object_ocr oo ON oo.object_id=o.id AND oo.engine='$ENGINE'
    WHERE p.deleted_at IS NULL AND p.type='webclip'"
}

echo "起始: 页|图|已识别 = $(stat)"
n=0
for page in $(todo); do
  n=$((n + 1))
  [ "$n" -gt "$LIMIT" ] && { echo "达到页数上限 $LIMIT，剩余下轮再跑"; break; }
  title=$(sql "SELECT left(title,44) FROM pages WHERE id='$page'::uuid")
  imgs=$(sql "SELECT count(o.id) FROM page_objects po JOIN objects o ON o.id=po.object_id AND o.mime LIKE 'image/%'
              WHERE po.page_id='$page'::uuid AND po.role='attachment'")
  pre=$(sql "SELECT count(*) FROM chunks c JOIN pages p ON p.id=c.page_id AND p.index_version=c.index_version WHERE c.page_id='$page'::uuid")
  printf '[%d] %s imgs=%s chunks=%s ... ' "$n" "${title:0:44}" "$imgs" "$pre"
  resp=$(curl -s -m 60 -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -X POST "$KH_BASE/admin/pages/$page/rebuild-index" -d '{"scope":"page"}')
  jid=$(sql "SELECT id FROM ingestion_jobs WHERE kind='rebuild' AND created_at >= now() - interval '40 seconds'
             ORDER BY created_at DESC LIMIT 1")
  [ -n "$jid" ] || { echo "入队失败: $resp"; continue; }
  st=""
  for i in $(seq 1 90); do
    sleep 5
    st=$(sql "SELECT status FROM ingestion_jobs WHERE id='$jid'::uuid")
    case "$st" in ready|failed|cancelled) break ;; esac
  done
  done_ocr=$(sql "SELECT count(*) FROM page_objects po JOIN objects o ON o.id=po.object_id
                  JOIN object_ocr x ON x.object_id=o.id AND x.engine='$ENGINE'
                  WHERE po.page_id='$page'::uuid AND po.role='attachment'")
  post=$(sql "SELECT count(*) FROM chunks c JOIN pages p ON p.id=c.page_id AND p.index_version=c.index_version WHERE c.page_id='$page'::uuid")
  printf 'job=%s status=%s 已识别=%s/%s chunks→%s\n' "${jid:0:8}" "$st" "$done_ocr" "$imgs" "$post"
done
echo "收尾: 页|图|已识别 = $(stat)"
