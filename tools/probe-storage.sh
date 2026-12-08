#!/usr/bin/env bash
# 对象存储缺省通道探针（决策复测）：fs 仍是运行期驱动、仍是真在用的落盘位置，
# 且 compose 默认拉起链路不再引用取不到的 MinIO 镜像、文档与之一致。
# 期望驱动可用 KH_EXPECT_DRIVER 覆盖（切到 S3 后跑 KH_EXPECT_DRIVER=minio）。
# 运行（WSL 内直连 API 与 kh-pg）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-storage.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
ROOT="$(cd .. && pwd)"
WANT="${KH_EXPECT_DRIVER:-fs}"
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }

probe_login || { echo "登录失败"; exit 1; }

# S-01 运行期驱动
h=$(curl -s --max-time 10 -b "$KH_JAR" "$KH_BASE/admin/health")
drv=$(printf '%s' "$h" | python3 -c 'import json,sys;print(json.load(sys.stdin)["checks"]["storage"].get("driver",""))' 2>/dev/null)
if [ "$drv" = "$WANT" ]; then
  ok "S-01 运行期存储驱动＝$WANT"
else
  no "S-01 运行期存储驱动＝$WANT" "实际 [$drv] 响应 $(printf '%s' "$h" | cut -c1-160)"
fi

# S-02 fs 驱动确实是落盘位置：取最新对象的 storage_key，比对磁盘字节数与库内 size
printf 'SELECT o.storage_key, o.size FROM objects o ORDER BY o.created_at DESC LIMIT 1;\n' > "$ROOT/apps/api/var/_q_storage.sql"
row=$(docker exec -i kh-pg psql -U kh -d kh -At -F '|' -f /dev/stdin < "$ROOT/apps/api/var/_q_storage.sql" 2>/dev/null | tr -d '\r' | head -1)
rm -f "$ROOT/apps/api/var/_q_storage.sql"
key=${row%%|*}
size=${row##*|}
if [ ! -f "$ROOT/apps/api/var/objects/$key" ]; then
  no "S-02 fs 上确有该对象" "var/objects/$key 不存在"
elif [ "$(wc -c < "$ROOT/apps/api/var/objects/$key" | tr -d ' ')" != "$size" ]; then
  no "S-02 磁盘字节数与库内一致" "key=$key 磁盘=$(wc -c < "$ROOT/apps/api/var/objects/$key") 库=$size"
else
  ok "S-02 最新对象在 fs 上字节一致（$(basename "$key") $size B）"
fi

# S-03 文档一致性：拉起顺序不得再点名 minio，且必须有决策段落
seq_bad=$(grep "minio" "$ROOT/infra/DEPLOYMENT.md" | grep "up -d" | grep -cv -- "--profile")  # 默认链路里点名 minio 的行数（显式 --profile s3 的说明除外）
has_decision=$(grep -c "对象存储（决策" "$ROOT/infra/DEPLOYMENT.md")
if [ "$seq_bad" = "0" ] && [ "$has_decision" = "1" ]; then
  ok "S-03 拉起顺序已不含 minio，且决策段落存在"
else
  no "S-03 拉起顺序已不含 minio，且决策段落存在" "点名 minio 的行=$seq_bad 决策段落=$has_decision"
fi

# S-04 compose 默认服务集不含 minio；--profile s3 才含
default_svcs=$(cd "$ROOT/infra" && docker compose -f compose.yml config --services 2>/dev/null | tr '\n' ' ')
s3_svcs=$(cd "$ROOT/infra" && docker compose -f compose.yml --profile s3 config --services 2>/dev/null | grep -c minio)
case " $default_svcs" in
  *" minio "*) no "S-04 compose 默认不拉 MinIO" "默认服务：$default_svcs" ;;
  *) [ "$s3_svcs" = "1" ] && ok "S-04 compose 默认无 minio、--profile s3 时恰好 1 个" || no "S-04 profile s3 应含 1 个 minio" "实际 $s3_svcs（默认：$default_svcs）" ;;
esac

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
