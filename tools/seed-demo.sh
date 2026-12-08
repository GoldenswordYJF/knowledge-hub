#!/usr/bin/env bash
# 演示数据：创建「产品与研发」空间与 4 篇文档，等待索引完成。
# 幂等：已存在的同名空间/页面不重复创建。用法：bash tools/seed-demo.sh [apiBase]
set -uo pipefail
BASE="${1:-http://127.0.0.1:4000}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@kh.local}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-change_me_admin}"
AJ="$(mktemp)"; trap 'rm -f "$AJ"' EXIT

curl -s -c "$AJ" -o /dev/null -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d "$(printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD")"
AC=$(awk '/kh_csrf/{print $7}' "$AJ")

jget() { python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get(sys.argv[1],""))' "$1"; }

SPACES=$(curl -s -b "$AJ" "$BASE/spaces")
SID=$(printf '%s' "$SPACES" | python3 -c '
import json,sys
for s in json.load(sys.stdin):
    if s.get("name")=="产品与研发": print(s["id"]); break
')
if [ -z "$SID" ]; then
  SID=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' \
    -X POST "$BASE/spaces" -d '{"name":"产品与研发","slug":"product-rd","description":"产品规划、技术文档与客户项目沉淀"}' | jget id)
  echo "space created: $SID"
else
  echo "space exists: $SID"
fi

create_page() { # title contentfile
  local title="$1" cfile="$2"
  local body
  body=$(python3 - "$SID" "$title" "$cfile" <<'PY'
import json,sys
sid,title,cf=sys.argv[1:4]
md=open(cf,encoding="utf-8").read()
print(json.dumps({"spaceId":sid,"title":title,"type":"note","content":{"markdown":md}},ensure_ascii=False))
PY
)
  local out
  out=$(curl -s -b "$AJ" -H "x-csrf-token: $AC" -H 'content-type: application/json' -X POST "$BASE/pages" -d "$body")
  printf '%s' "$out" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d.get("id") or d)'
}

tmpd=$(mktemp -d); trap 'rm -rf "$tmpd" "$AJ"' EXIT
cat > "$tmpd/deploy.md" <<'MD'
# 内网部署手册 v2

## 1. 环境准备

局域网部署建议使用 Docker Compose，宿主机要求 16 核 CPU、64 GB 内存、1 TB SSD。数据卷必须放在非系统盘（例如 `/data/kh`），避免系统盘写满导致数据库不可用。所有服务仅监听内网地址，不直接暴露公网。

## 2. 部署步骤

### 2.1 镜像

从内网镜像仓库拉取 `kh-api`、`kh-web`、`pgvector/pgvector:pg16` 与 `redis:7.2`，校验镜像签名后执行 `docker compose up -d`。首次启动会自动执行数据库迁移与 bootstrap 管理员初始化。

### 2.2 数据卷

PostgreSQL 数据目录挂载到 `/data/kh/pg`，Redis 使用 AOF 持久化到 `/data/kh/redis`，对象文件位于 `/data/kh/objects`。修改 compose 文件中的 `KH_HOST_IP` 指向宿主机内网地址，供容器访问本地模型服务。

## 3. 备份与恢复

建议每日 02:00 执行 `pg_dump` 全量备份，保留 30 天；同时将 MinIO / 本地对象目录同步到备份盘。备份完成后必须校验 `pg_restore --list` 可以读取归档。恢复流程：停止 API 与 Worker，恢复数据库与对象文件，启动服务后重建索引，最后抽查问答引用是否正确。

## 4. 故障排查

- 问答超时：先检查嵌入服务 8081 是否在线，再查看 Worker 日志中的 `EMBED` 错误。
- 索引卡住：在维护模式的「任务与索引」中重试，或对单页执行重建索引。
- 磁盘告警：检查 `/data/kh/pg` 的 WAL 占用，必要时清理过期归档。
MD
cat > "$tmpd/roadmap.md" <<'MD'
# 2026 Q4 产品路线图

## 目标

让内网知识库成为团队默认的信息入口：文档可搜、可问、可分享，且权限边界清晰。

## 里程碑

1. 10 月：完成知识库 M1，覆盖登录、空间、文档、上传解析、混合检索与全库问答。
2. 11 月：上线三模式界面（简洁 / 工作台 / 维护），支持本地模型与 OpenAI 兼容服务自动发现。
3. 12 月：完成运维专项，包括每日备份、30 天回收站清理、索引健康度看板。

## 运维专项

备份采用每日全量 + 每周归档校验；发布前执行冒烟套件；模型服务异常时问答自动降级并提示用户。所有危险操作（批量归档、全库重建、恢复备份）必须二次确认。
MD
cat > "$tmpd/interview.md" <<'MD'
# 客户访谈纪要

## 背景

访谈对象为两家制造业客户的 IT 负责人，重点关注私有化部署、权限隔离与内网可用性。

## 关键结论

- 数据不能出内网，模型必须本地运行；对回答中的引用来源要求可点击追溯。
- 权限需要按空间隔离，并支持单篇文档的例外授权；离职员工账号要能立即停用。
- 备份与恢复是采购硬性指标，要求提供恢复演练记录。
- 搜索体验优先于花哨功能：Ctrl+K 全局搜索、按标题联想、最近文档是最高频入口。

## 后续动作

整理部署清单与备份方案，安排一次内网 PoC；补充 ACL 例外场景的演示数据。
MD
cat > "$tmpd/onboarding.md" <<'MD'
# 新员工入职指南

## 第一天

领取账号后登录知识库，先阅读《内网部署手册 v2》的环境准备章节。默认进入简洁模式，可以直接提问或把文件拖进窗口上传。

## 权限申请

加入空间需要空间管理员邀请；只读成员可以阅读和问答，但不能编辑正文或删除文档。需要编辑权限时在空间成员页申请角色变更。

## 常用操作

- 全局搜索：Ctrl/Cmd + K，默认问 AI，Tab 切换到搜索。
- 新建笔记：工作台顶栏「＋新建笔记」，保存后自动进入索引队列。
- 分享：公开分享需要审批，链接可设置密码与有效期。
MD

P1=$(create_page "内网部署手册 v2" "$tmpd/deploy.md")
P2=$(create_page "2026 Q4 产品路线图" "$tmpd/roadmap.md")
P3=$(create_page "客户访谈纪要" "$tmpd/interview.md")
P4=$(create_page "新员工入职指南" "$tmpd/onboarding.md")
echo "pages: $P1 $P2 $P3 $P4"

for i in $(seq 1 40); do
  n=$(docker exec kh-pg psql -q -U kh -d kh -tAc \
    "select count(*) from pages p where p.space_id='$SID' and p.index_version>0 and exists (select 1 from chunks c where c.page_id=p.id and c.index_version=p.index_version)" 2>/dev/null | tr -d '\r')
  [ "${n:-0}" -ge 4 ] && { echo "indexed: $n/4 after $((i*3))s"; exit 0; }
  sleep 3
done
echo "index incomplete: ${n:-0}/4"; exit 1