#!/usr/bin/env bash
# 离线恢复（设计 F-10）：DB → 对象目录 → 校验计数。索引重建由 restore-drill.sh 继续。
# 必须显式 --yes；默认拒绝恢复进生产库 kh / 生产对象目录。
# 用法：bash tools/restore-backup.sh --backup <id|目录> [--target kh_restore] [--objects-dir DIR] --yes
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPS_API="$ROOT/apps/api"
PG_CONTAINER="${KH_PG_CONTAINER:-kh-pg}"
PG_USER="${KH_PG_USER:-kh}"
BACKUP_DIR="${BACKUP_DIR:-$APPS_API/var/backups}"
LIVE_OBJECTS="$APPS_API/var/objects"

BACKUP=""; TARGET="kh_restore"; OBJECTS_DIR="$APPS_API/var/objects-restored"; YES=0; ALLOW_LIVE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --backup) BACKUP="${2:-}"; shift 2;;
    --target) TARGET="${2:-}"; shift 2;;
    --objects-dir) OBJECTS_DIR="${2:-}"; shift 2;;
    --yes) YES=1; shift;;
    --allow-live) ALLOW_LIVE=1; shift;;
    -h|--help) sed -n '1,6p' "$0"; exit 0;;
    *) echo "未知参数: $1"; exit 2;;
  esac
done

[ -n "$BACKUP" ] || { echo "缺少 --backup <id|目录>"; exit 2; }
if [[ "$BACKUP" == */* ]]; then SRC="$BACKUP"; else SRC="$BACKUP_DIR/$BACKUP"; fi
SRC="$(cd "$SRC" 2>/dev/null && pwd)" || { echo "备份目录不存在: $BACKUP"; exit 2; }
[ -f "$SRC/kh.dump" ] || { echo "缺少 $SRC/kh.dump"; exit 2; }
[ -f "$SRC/manifest.json" ] || { echo "缺少 $SRC/manifest.json"; exit 2; }

[[ "$TARGET" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "非法库名: $TARGET"; exit 2; }
if [ "$ALLOW_LIVE" -ne 1 ]; then
  case "$TARGET" in
    kh|postgres|template0|template1) echo "拒绝恢复进 $TARGET（需要 --allow-live 才可操作生产库）"; exit 2;;
  esac
  if [ "$(cd "$(dirname "$OBJECTS_DIR")" 2>/dev/null && pwd)/$(basename "$OBJECTS_DIR")" = "$LIVE_OBJECTS" ]; then
    echo "拒绝覆盖生产对象目录 $LIVE_OBJECTS（需要 --allow-live）"; exit 2
  fi
fi

echo "备份：$SRC"
echo "目标库：$TARGET    对象目录：$OBJECTS_DIR"
if [ "$YES" -ne 1 ]; then
  echo "DRY-RUN：未执行。确认后加 --yes。"
  exit 2
fi

START=$(date +%s)
echo "[1/4] 重建目标库（DROP/CREATE $TARGET）"
docker exec "$PG_CONTAINER" psql -q -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$TARGET\" WITH (FORCE)" \
  -c "CREATE DATABASE \"$TARGET\""
echo "[2/4] pg_restore（schema/data）"
docker exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$TARGET" --no-owner --no-privileges < "$SRC/kh.dump"
echo "[3/4] 对象镜像 → $OBJECTS_DIR"
if [ "$OBJECTS_DIR" != "$LIVE_OBJECTS" ] || [ "$ALLOW_LIVE" -eq 1 ]; then
  rm -rf "$OBJECTS_DIR"
fi
mkdir -p "$OBJECTS_DIR"
if [ -d "$SRC/objects" ]; then cp -a "$SRC/objects/." "$OBJECTS_DIR/"; fi
echo "[4/4] 计数校验（manifest vs 恢复库）"
python3 - "$SRC/manifest.json" "$PG_CONTAINER" "$PG_USER" "$TARGET" <<'PY'
import json,sys,subprocess
manifest=json.load(open(sys.argv[1],encoding="utf-8"))
container,user,db=sys.argv[2:5]
tables={"users":"users","spaces":"spaces","pages":"pages","objects":"objects","chunks":"chunks",
        "chatSessions":"chat_sessions","citations":"message_citations","ingestionJobs":"ingestion_jobs"}
bad=0
for key,table in tables.items():
    want=manifest.get("counts",{}).get(key)
    if want is None: continue
    got=int(subprocess.check_output(["docker","exec",container,"psql","-q","-U",user,"-d",db,"-tAc",f"SELECT count(*) FROM {table}"],text=True).strip())
    ok = "OK" if got==want else "MISMATCH"
    if got!=want: bad+=1
    print(f"  {key}: want={want} got={got} {ok}")
if manifest.get("objects",{}).get("files") is not None:
    print(f"  objects mirror: files={manifest['objects']['files']} bytes={manifest['objects']['bytes']}")
sys.exit(1 if bad else 0)
PY
ELAPSED=$(( $(date +%s) - START ))
echo "恢复完成：${ELAPSED}s（DB+对象+计数校验）。索引重建：bash tools/restore-drill.sh --backup $SRC --skip-restore"
echo "用该库启动：DATABASE_URL=postgresql://$PG_USER:${PG_PASSWORD:-change_me_pg}@localhost:5432/$TARGET STORAGE_FS_ROOT=$OBJECTS_DIR node apps/api/dist/main.js"