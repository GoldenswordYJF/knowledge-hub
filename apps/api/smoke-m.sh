#!/usr/bin/env bash
# M1-B.4 冒烟：STORAGE_DRIVER=minio 走真实 S3 协议（本机用 RustFS 1.0.6 验证，MinIO 同协议）。
# 覆盖 上传→落桶→下载→回收站purge→备份对象镜像 全链路，并证明字节没有落到 var/objects。
# 运行（WSL 内，先起对象服务）：bash apps/api/smoke-m.sh
#   依赖：MINIO_ENDPOINT 指向可用 S3 服务；缺省 127.0.0.1:9000（~/rustfs/rustfs server ~/rustfs/data --address :9000）
set -uo pipefail
cd "$(dirname "$0")"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:change_me_pg@localhost:5432/kh}"
export PORT="${PORT:-4013}" NODE_ENV=development
export STORAGE_DRIVER=minio
export MINIO_ENDPOINT="${MINIO_ENDPOINT:-127.0.0.1:9000}"
export MINIO_ACCESS_KEY="${MINIO_ACCESS_KEY:-khadmin}"
export MINIO_SECRET_KEY="${MINIO_SECRET_KEY:-kh-test-secret-123}"
export MINIO_BUCKET="${MINIO_BUCKET:-kh-objects}"
BASE="http://127.0.0.1:$PORT"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"; ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
RUN="$(date +%s)$$"
AJ=/tmp/kh_m_a_$RUN.txt
FILE=/tmp/kh_m_file_$RUN.txt
MIRROR=/tmp/kh_m_mirror_$RUN
API_LOG=smoke_m_api_$RUN.log
OBJ_SHA=""; PAGE=""; SID=""
pass=0; fail=0
chk(){ if [ "$2" = "$3" ]; then echo "PASS $1 ($3)"; pass=$((pass+1)); else echo "FAIL $1 want=$2 got=$3"; fail=$((fail+1)); fi; }
yes(){ [ "$1" = "yes" ] && chk "$2" yes yes || chk "$2" yes no; }
psql(){ docker exec kh-pg psql -q -U kh -d kh -tAc "$1" 2>/dev/null | tr -d '\r'; }
csrf(){ awk '/kh_csrf/{print $7}' "$1"; }
jget(){ python3 -c 'import json,sys;d=json.load(sys.stdin);
for k in sys.argv[1].split("."):
    d=d.get(k,{}) if isinstance(d,dict) else {}
print(d if not isinstance(d,(dict,list)) else json.dumps(d,ensure_ascii=False))' "$1"; }

# 用驱动自己读写 S3，bash 侧只做断言（避免另写一套签名）。
s3stat(){ node --input-type=module -e '
const { S3Storage } = await import("./dist/storage/s3.storage.js");
const s = new S3Storage({ endpoint: process.env.MINIO_ENDPOINT, accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY, bucket: process.env.MINIO_BUCKET, useSsl: false, region: "us-east-1" });
try { console.log("BYTES=" + (await s.get(process.argv[1])).byteLength); }
catch (e) { console.log(e.name); }' "$1"; }

cleanup(){
  [ -n "${SRV:-}" ] && kill $SRV 2>/dev/null
  if [ -n "$PAGE" ]; then psql "DELETE FROM ingestion_jobs WHERE page_id='$PAGE'" >/dev/null; fi
  if [ -n "$SID" ]; then
    psql "DELETE FROM page_objects WHERE page_id IN (SELECT id FROM pages WHERE space_id='$SID')" >/dev/null
    psql "DELETE FROM chunks WHERE page_id IN (SELECT id FROM pages WHERE space_id='$SID')" >/dev/null
    psql "DELETE FROM pages WHERE space_id='$SID'" >/dev/null
    psql "DELETE FROM spaces WHERE id='$SID'" >/dev/null
  fi
  [ -n "$OBJ_SHA" ] && psql "DELETE FROM objects WHERE sha256='$OBJ_SHA'" >/dev/null
  rm -rf "$AJ" "$FILE" "$MIRROR" "$API_LOG"
}
trap cleanup EXIT

node dist/main.js > "$API_LOG" 2>&1 & SRV=$!
for i in $(seq 1 40); do curl -sf "$BASE/health" >/dev/null && break; sleep 1; done
curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(csrf "$AJ")
[ -n "$AC" ] || { echo "ABORT: admin 登录失败（对象服务不可达？先起 RustFS/MinIO）"; tail -20 "$API_LOG"; exit 2; }

# 1) 桶就绪（path-style PUT /{bucket}/，已存在也算通过）
BK=$(node --input-type=module -e '
const { signedHeaders } = await import("./dist/storage/s3.storage.js");
const { createHash } = await import("node:crypto");
const cfg = { endpoint: process.env.MINIO_ENDPOINT, accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY, bucket: process.env.MINIO_BUCKET, useSsl: false, region: "us-east-1" };
const h = signedHeaders(cfg, "PUT", "/" + cfg.bucket + "/", createHash("sha256").update(Buffer.alloc(0)).digest("hex"), new Date());
const r = await fetch("http://" + cfg.endpoint + "/" + cfg.bucket + "/", { method: "PUT", headers: h });
console.log(r.status);')
chk "bucket-ready" "yes" "$([ "$BK" = "200" ] || [ "$BK" = "409" ] && echo yes)"

# 2) 健康检查如实报驱动
HL=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" "$BASE/admin/health")
chk "health-driver" "minio" "$(echo "$HL" | jget checks.storage.driver)"
yes "$(echo "$HL" | python3 -c 'import json,sys;c=json.load(sys.stdin)["checks"]["storage"];print("yes" if c.get("endpoint") and c.get("bucket") and "root" not in c else "no")')" "health-endpoint-no-fsroot"

# 3) 上传一份内容唯一的文本（sha256 不与既有对象撞车，绕开去重复用）
head -c 204800 /dev/urandom | base64 > "$FILE"
echo "kh-minio-$RUN" >> "$FILE"
SIZE=$(wc -c < "$FILE" | tr -d ' ')
LOCAL_SHA=$(sha256sum "$FILE" | cut -c1-64)
SPACE=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/spaces" \
  -d "{\"name\":\"M $RUN\",\"slug\":\"m-$RUN\"}")
SID=$(echo "$SPACE" | jget id)
OUT=$(curl -s -m 60 -w '\n%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" \
  -F "file=@$FILE;type=text/plain" -F "spaceId=$SID" "$BASE/uploads")
CODE=${OUT##*$'\n'}; BODY=${OUT%$'\n'*}
chk "upload-201" "201" "$CODE"
PAGE=$(echo "$BODY" | jget pageId); OBJ=$(echo "$BODY" | jget objectId)
OBJ_SHA=$(psql "SELECT sha256 FROM objects WHERE id='$OBJ'")
KEY=$(psql "SELECT storage_key FROM objects WHERE id='$OBJ'")
chk "object-sha-matches-local" "$LOCAL_SHA" "$OBJ_SHA"
chk "storage-key-layout" "source/${OBJ_SHA:0:2}/${OBJ_SHA:2:2}/${OBJ_SHA}.txt" "$KEY"

# 4) 字节只在 S3：本地对象根目录里不得出现该文件
yes "$([ -e "var/objects/$KEY" ] && echo no || echo yes)" "bytes-not-on-fs"
chk "s3-has-bytes" "BYTES=$SIZE" "$(s3stat "$KEY")"

# 5) 下载走存储端口取回，字节一致
DL=/tmp/kh_m_dl_$RUN.bin
code=$(curl -s -m 60 -o "$DL" -w '%{http_code}' -b "$AJ" -H "x-csrf-token: $AC" "$BASE/pages/$PAGE/objects/$OBJ/download")
chk "download-200" "200" "$code"
chk "download-sha" "$LOCAL_SHA" "$(sha256sum "$DL" | cut -c1-64)"

# 6) 备份对象镜像（此时本轮对象还在桶里）：非 fs 驱动按 objects 表逐条经端口取回
mirror(){ node --input-type=module -e '
const { PrismaService } = await import("./dist/prisma/prisma.service.js");
const { BackupExecutor } = await import("./dist/backup/backup.executor.js");
const { S3Storage } = await import("./dist/storage/s3.storage.js");
const cfg = { endpoint: process.env.MINIO_ENDPOINT, accessKey: process.env.MINIO_ACCESS_KEY,
  secretKey: process.env.MINIO_SECRET_KEY, bucket: process.env.MINIO_BUCKET, useSsl: false, region: "us-east-1" };
const ex = new BackupExecutor(new PrismaService(), new S3Storage(cfg));
console.log(JSON.stringify(await ex.mirrorObjects(process.argv[1])));' "$1"; }
rm -rf "$MIRROR"; MT=$(mirror "$MIRROR")
KEYS=$(psql "SELECT count(DISTINCT storage_key) FROM objects")
chk "mirror-accounts-every-key" "$KEYS" "$(( $(echo "$MT" | jget files) + $(echo "$MT" | jget skipped) ))"
yes "$([ "$(echo "$MT" | jget files)" -ge 1 ] && echo yes)" "mirror-read-at-least-one"
chk "mirror-bytes-of-our-object" "$SIZE" "$(echo "$MT" | jget bytes)"
chk "mirror-file-content-sha" "$LOCAL_SHA" "$(sha256sum "$MIRROR/$KEY" 2>/dev/null | cut -c1-64)"

# 7) 回收站彻底删除要真的回收 S3 字节
curl -s -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -X DELETE "$BASE/pages/$PAGE"
PP=$(curl -s -w '%{http_code}' -o /dev/null -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
  -X POST "$BASE/pages/bulk-purge" -d "{\"ids\":[\"$PAGE\"]}")
chk "purge-201" "201" "$PP"
chk "s3-bytes-released" "ObjectMissingError" "$(s3stat "$KEY")"
rm -rf "$MIRROR"; MT2=$(mirror "$MIRROR")
chk "mirror-after-purge-accounts" "$(psql "SELECT count(DISTINCT storage_key) FROM objects")" \
  "$(( $(echo "$MT2" | jget files) + $(echo "$MT2" | jget skipped) ))"
yes "$([ "$(echo "$MT2" | jget skipped)" -ge 1 ] && echo yes)" "mirror-skips-missing-bytes"

echo
echo "PASS=$pass FAIL=$fail  (对象服务 $MINIO_ENDPOINT 桶 $MINIO_BUCKET，本轮对象 $OBJ_SHA)"
bash "$(dirname "$0")/../../tools/purge-probe-spaces.sh" >/dev/null 2>&1 || true
[ "$fail" = "0" ]
