#!/usr/bin/env bash
# 恢复演练（验收 7.7 #11）：备份 → 临时库 kh_restore → 对象镜像 → 计数校验 → 重建索引，记录 RTO。
# 不触碰生产库 kh / var/objects；drill 库与对象目录保留供检查。
# 用法：bash tools/restore-drill.sh [--backup <id>] [--target kh_restore] [--port 4017]
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPS_API="$ROOT/apps/api"
PG_CONTAINER="${KH_PG_CONTAINER:-kh-pg}"
PG_USER="${KH_PG_USER:-kh}"
BACKUP_DIR="${BACKUP_DIR:-$APPS_API/var/backups}"
BACKUP=""; TARGET="kh_restore"; PORT="${DRILL_PORT:-4017}"; OBJECTS_DIR="$APPS_API/var/objects-restored"
while [ $# -gt 0 ]; do
  case "$1" in
    --backup) BACKUP="${2:-}"; shift 2;;
    --target) TARGET="${2:-}"; shift 2;;
    --port) PORT="${2:-}"; shift 2;;
    -h|--help) sed -n '1,5p' "$0"; exit 0;;
    *) echo "未知参数: $1"; exit 2;;
  esac
done
[ "$TARGET" != "kh" ] || { echo "拒绝使用生产库作为演练目标"; exit 2; }

psqlq(){ docker exec "$PG_CONTAINER" psql -q -U "$PG_USER" -d "$1" -tAc "$2" 2>/dev/null | tr -d '\r'; }
if [ -z "$BACKUP" ]; then
  BACKUP=$(psqlq kh "SELECT id FROM backups WHERE status='success' ORDER BY finished_at DESC LIMIT 1")
fi
[ -n "$BACKUP" ] || { echo "没有可用备份，请先 POST /admin/backups"; exit 2; }
[ -d "$BACKUP_DIR/$BACKUP" ] || { echo "备份目录不存在: $BACKUP_DIR/$BACKUP"; exit 2; }

START=$(date +%s)
echo "== [1/3] 恢复备份 $BACKUP → $TARGET =="
bash "$ROOT/tools/restore-backup.sh" --backup "$BACKUP" --target "$TARGET" --objects-dir "$OBJECTS_DIR" --yes || exit 1
RESTORE_END=$(date +%s)

echo "== [2/3] 启动演练栈（API :$PORT + Worker，Redis db1）=="
(
  cd "$APPS_API"
  export DATABASE_URL="postgresql://$PG_USER:${PG_PASSWORD:-change_me_pg}@localhost:5432/$TARGET"
  export STORAGE_FS_ROOT="$OBJECTS_DIR" REDIS_URL="${DRILL_REDIS_URL:-redis://127.0.0.1:6379/1}"
  export PORT="$PORT" NODE_ENV=development
  node dist/main.js > /tmp/kh_drill_api.log 2>&1 & echo $! > /tmp/kh_drill_api.pid
  node dist/worker-main.js > /tmp/kh_drill_worker.log 2>&1 & echo $! > /tmp/kh_drill_worker.pid
)
API_PID=$(cat /tmp/kh_drill_api.pid); WRK_PID=$(cat /tmp/kh_drill_worker.pid)
cleanup(){ kill "$WRK_PID" "$API_PID" 2>/dev/null; rm -f /tmp/kh_drill_api.pid /tmp/kh_drill_worker.pid; }
trap cleanup EXIT

BASE="http://127.0.0.1:$PORT"; AJ=/tmp/kh_drill_cookie.txt
for i in $(seq 1 60); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "${ADMIN_EMAIL:-admin@kh.local}" "${ADMIN_PASSWORD:-change_me_admin}")"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")
[ -n "$AC" ] || { echo "演练栈登录失败"; tail -20 /tmp/kh_drill_api.log; exit 1; }

echo "== [3/3] 全量重建索引并等待完成 =="
PAGES=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/admin/index/rebuild" -d '{"scope":"all"}' | python3 -c 'import json,sys;print(json.load(sys.stdin).get("pages",-1))')
echo "  重建页数：$PAGES"
ACTIVE="status IN ('queued','parsing','chunking','embedding','indexing')"
seen=0
for i in $(seq 1 900); do
  act=$(psqlq "$TARGET" "SELECT count(*) FROM ingestion_jobs WHERE $ACTIVE")
  [ "${act:-1}" -gt 0 ] && seen=1
  if [ "$seen" -eq 1 ] && [ "${act:-1}" -eq 0 ]; then break; fi
  sleep 2
done
REBUILD_END=$(date +%s)

echo "== 校验 =="
ok=1
# 只要求“备份前有块的页”重建后仍有活版本块；空笔记/加密 PDF 等本就没块的页不算失败。
missing=$(psqlq "$TARGET" "SELECT count(*) FROM pages p WHERE p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM chunks c WHERE c.page_id=p.id) AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.page_id=p.id AND c.index_version=p.index_version)")
chunks=$(psqlq "$TARGET" "SELECT count(*) FROM chunks")
pages_live=$(psqlq "$TARGET" "SELECT count(*) FROM pages WHERE deleted_at IS NULL")
indexed_pages=$(psqlq "$TARGET" "SELECT count(DISTINCT page_id) FROM chunks")
echo "  曾索引页未恢复：${missing:-?}（应 0） ；活页 ${pages_live:-?} / 有块页 ${indexed_pages:-?} / chunks ${chunks:-?}"
[ "${missing:-1}" -eq 0 ] && [ "${chunks:-0}" -gt 0 ] || ok=0
[ "$seen" -eq 1 ] || { echo "  重建任务未观察到运行"; ok=0; }

TOTAL=$(( REBUILD_END - START ))
RESTORE_SEC=$(( RESTORE_END - START ))
REBUILD_SEC=$(( REBUILD_END - RESTORE_END ))
cat > "$BACKUP_DIR/$BACKUP/restore-drill.json" <<JSON
{
  "backupId": "$BACKUP",
  "targetDb": "$TARGET",
  "objectsDir": "$OBJECTS_DIR",
  "startedAt": "$(date -u -d "@$START" +%Y-%m-%dT%H:%M:%SZ)",
  "finishedAt": "$(date -u -d "@$REBUILD_END" +%Y-%m-%dT%H:%M:%SZ)",
  "restoreSec": $RESTORE_SEC,
  "rebuildSec": $REBUILD_SEC,
  "totalSec": $TOTAL,
  "pagesRebuilt": ${PAGES:-0},
  "livePages": ${pages_live:-0},
  "indexedPages": ${indexed_pages:-0},
  "chunks": ${chunks:-0},
  "lostIndexedPages": ${missing:-0},
  "ok": $([ "$ok" -eq 1 ] && echo true || echo false)
}
JSON
echo "RTO 实测：恢复 ${RESTORE_SEC}s + 重建 ${REBUILD_SEC}s = 总计 ${TOTAL}s（预算 7200s）"
echo "演练记录：$BACKUP_DIR/$BACKUP/restore-drill.json"
[ "$ok" -eq 1 ]