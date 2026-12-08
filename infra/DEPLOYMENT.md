# Knowledge Hub 部署流程（spike 阶段记录）

> 状态：Spike A（PG+pgvector+pg_jieba）与 Spike B（NPU 嵌入服务）均已通过实测验证。本文档随搭建过程持续更新，最终收敛为 M1 lan profile 的可复现部署手册。
> 上游：[详细设计](../../docs/design/README.md)、[需求 v0.3](../../docs/LLM知识库协作系统-需求文档-v0.3.md)。

## 0. 本机环境实测（2026-11-20）

| 项 | 实测结论 |
| --- | --- |
| 容器运行时 | **Docker Desktop 未安装**；Docker 引擎在 WSL2 发行版 `ubuntu-fpga` 内，`docker 29.6.1` + `compose v5.3.1`，storage driver `overlayfs`，root `/var/lib/docker` |
| 共享引擎 | 该引擎已有其他项目容器在跑（zero-trust、geo-monitor）。**spike 必须用独立 project name / 端口 / 命名卷**，不得复用或清理他人容器 |
| 资源 | 24 vCPU / 7.8GiB 内存（可用约 6.7GiB）/ `/var/lib/docker` 所在盘剩余 772G |
| 端口 | 5432/6379/8080/8081/9000/9001/3306/4000/4100 在 WSL 内均空闲 |
| 出网 | Docker Hub 直连不通；registry-mirrors 中 `docker.xuanyuan.me` **403 损坏**，`docker.1ms.run`/`docker.m.daocloud.io` 可用（401 鉴权挑战属正常）。GitHub 直连不通，须走宿主机代理 `172.29.64.1:7897`。apt 默认源 deb.debian.org 极慢（~20min 卡死），换 tuna 后 ~21MB/s |
| 国内源 | **默认走国内源**：apt→`mirrors.tuna.tsinghua.edu.cn`（实测 ~21MB/s，aliyun 仅 ~1MB/s）；pip→`pypi.tuna.tsinghua.edu.cn`；模型→ModelScope（~37MB/s）。不好用再兜底代理 |
| 网络模式 | WSL NAT 模式，localhost 代理不自动镜像；WSL 内用代理须指向宿主机 IP `172.29.64.1` 而非 127.0.0.1 |
| 模型服务 | 对话模型 Basalt 在宿主机 8080；**嵌入服务 Qwen3-Embedding-0.6B 在宿主机 8081（Intel NPU）**，WSL 容器经 `172.29.64.1:8081` 访问（实测可达） |
| NPU | Intel AI Boost（Arrow Lake-HX，PCI VEN_8086 DEV_AD1D），OpenVINO 2026.4.1 可见 `NPU` 设备；驱动版本 1003717 |

### 调用 Docker 的方式

所有 docker 命令在 WSL 内执行。从 Windows Git Bash 调用：

```bash
wsl.exe -d ubuntu-fpga -- bash -lc '<docker 命令>'
```

注意：`wsl.exe` 重定向输出为 UTF-16，直接管道会乱码。**把结果写到 `/mnt/d/Models/...` 文件再用 Read 读取**最稳。D 盘在 WSL 内挂载于 `/mnt/d`。

## 1. Spike A：PG16 + pgvector + pg_jieba 自定义镜像

目标：验证设计 6.x 的扩展组合与 ACL/混合检索 SQL 可执行，避免 Windows 本地编译。

方案（多阶段构建，运行时镜像不被编译工具污染）：
- builder 阶段：`postgres:16-bookworm` + PGDG `postgresql-server-dev-16` + cmake/g++/git，源码编译 `pgvector v0.8.0` 与 `pg_jieba`（含 cppjieba 子模块）。
- runtime 阶段：`postgres:16-bookworm`，仅拷入 pgvector + pg_jieba 的 `.so` / `.control` / `.sql` / 词典文件。
- citext 由 postgres contrib 提供，`CREATE EXTENSION` 验证。

> 不用 `pgvector/pgvector:pg16` 基础镜像：镜像加速对其 403。统一以 `postgres:16-bookworm` 为底，pgvector 也源码编译。

落点与已建文件：
- `infra/spike/pg/Dockerfile`：多阶段构建（builder 编译 pg_jieba，runtime 拷产物）。
- `infra/spike/docker-compose.yml`：project `kh-spike`，容器 `kh-spike-pg`，端口 5432，命名卷 `kh_spike_pgdata`，init 目录挂载。
- `infra/spike/pg/init/01-schema.sql`：扩展 + ACL/检索测试最小子集（users/spaces/space_members/pages/page_acl/chunks + HNSW/GIN + 加权 tsv 触发器）。
- `infra/spike/pg/test/02-acl-search.sql`：6.6 ACL 递归（none 例外屏蔽子树、软删祖先截断）+ 中文分词 + 6.7 稀疏/稠密召回。

pg_jieba 安装路径（实测 CMakeLists）：`.so`→`pkglibdir`，`pg_jieba.control`/`pg_jieba--1.1.1.sql`→`sharedir/extension`，词典→`sharedir/tsearch_data`（重命名 `jieba_base.dict`/`jieba_user.dict` 等）。builder 用 `-DPostgreSQL_PG_CONFIG=/usr/bin/pg_config` 强制 PGDG 头文件，路径与 runtime 一致。

### 构建踩坑与修复（实测）

1. **镜像加速 403**：`docker.xuanyuan.me` 对 `pgvector/pgvector` 与 `postgres:16-bookworm` 均 403。改为显式 `docker pull docker.1ms.run/library/postgres:16-bookworm` 再 `docker tag` 为本地名，避开坏 mirror，不动共享 daemon 配置。
2. **credential helper 残留**：`~/.docker/config.json` 含 `credsStore: desktop.exe`（Docker Desktop 卸载残留），pull 报 `docker-credential-desktop.exe not found`。用 jq 删 `credsStore`/`credHelpers`（先备份 `.bak-kh`），属客户端配置可逆。
3. **apt 卡死**：默认 deb.debian.org ~20min 无进展（CPU 全空闲、网络 I/O 停滞）。Dockerfile 内 sed 换 tuna 源 + `Acquire::Retries/Timeout`，~21MB/s。
4. **GitHub 直连不通**：git clone 经 `-c http.proxy/-c https.proxy="$HOST_PROXY"`（ARG 默认 `http://172.29.64.1:7897`），子模块克隆同样走代理。
5. **pg_jieba CMake `PostgreSQL_TYPE_INCLUDE_DIR-NOTFOUND`**：FindPostgreSQL 未定位 server 头目录。显式传 `-DPostgreSQL_TYPE_INCLUDE_DIR=/usr/include/postgresql/16/server` 修复。
6. **容器随 WSL 会话退出**：`wsl.exe -- bash -lc` 结束时容器被 fast-shutdown。compose 加 `restart: unless-stopped`。
7. **pg_jieba GUC 警告**：未 preload 时 `to_tsvector` 仍可用但报 "Variables can't be configured"。compose `command: postgres -c shared_preload_libraries=pg_jieba` 消除。

构建与启动（WSL 内）：

```bash
cd /mnt/d/Models/knowledge-hub/infra/spike
bash scripts/build-spike-a.sh        # 显式拉基础镜像 + docker compose -p kh-spike build pg
docker compose -p kh-spike up -d pg  # restart unless-stopped + shared_preload_libraries=pg_jieba
bash scripts/verify-spike-a.sh       # 扩展/分词/索引 + ACL/检索测试 SQL
```

### 验证实测结果（通过）

镜像 `kh-spike/pg16-vector-jieba:16`（660MB）。

| 验证项 | 结果 |
| --- | --- |
| 扩展 | citext 1.6 / pg_jieba 1.1.1 / vector 0.8.0 / plpgsql 1.0 |
| 中文分词 | `to_tsvector('jiebacfg','知识库协作系统的混合检索与权限过滤')` → `'协作':2 '权限':8 '检索':6 '混合':5 '知识库':1 '系统':3 '过滤':9` |
| 索引 | chunks HNSW `vector_cosine_ops m=16 ef_construction=64` + GIN(tsv) + UNIQUE(page_id,ordinal,index_version) |
| 6.6 ACL | member 仅见 root；child/grandchild 被 none 例外屏蔽；secret-s2 无成员关系不可见 ✓ |
| 软删祖先截断 | 软删 root 后 grandchild 可见性按设计变化 ✓ |
| 稀疏召回 | 命中含"部署/检索"chunk，标题 A 权重 score=0.1667 ✓ |
| 稠密召回 | HNSW 余弦排序：查询向量末维 0.5 → chunk302=1.0000 排前、chunk301=0.9929 次之 ✓ |

> 稠密测试初版用 `array_fill(常量)` 生成向量，所有维度同值 → 任意两向量余弦恒为 1，无法区分排序。改为末维差异化的真实方向向量后排序正确。

## 2. Spike B：8081 嵌入服务 Qwen3-Embedding-0.6B（Intel NPU）

目标：用 Intel NPU 跑 Qwen3-Embedding-0.6B，OpenAI 兼容 `/v1/embeddings`，1024 维，验证正确性与吞吐。
**选型已冻结：OpenVINO 2026.4.1 + optimum-intel，宿主机 Windows 进程（NPU 在宿主机），端口 8081。**

### 环境搭建（Windows 宿主机）

```bat
cd D:\Models\knowledge-hub
python -m venv .venv-embed
.venv-embed\Scripts\python -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple ^
  torch "openvino>=2025.2" "openvino-tokenizers>=2025.2" transformers accelerate fastapi "uvicorn[standard]" modelscope numpy
:: optimum-intel 需 git 版（含 Qwen3 feature-extraction 支持），走代理
set HTTPS_PROXY=http://127.0.0.1:7897
.venv-embed\Scripts\python -m pip install "optimum-intel @ git+https://github.com/huggingface/optimum-intel.git"
```

实测版本：torch 2.15.0 / openvino 2026.4.1 / transformers 5.15.1 / optimum-intel 2.3.0.dev0。
`ov.Core().available_devices` → `['CPU','GPU.0','GPU.1','NPU']`，NPU = Intel AI Boost。

### 模型下载与导出

```bat
:: ModelScope 下载（~37MB/s，1.19GB）
.venv-embed\Scripts\python -c "from modelscope import snapshot_download; snapshot_download('Qwen/Qwen3-Embedding-0.6B', cache_dir=r'D:\Models\knowledge-hub\models')"
:: 导出 OpenVINO IR（feature-extraction，fp16）
.venv-embed\Scripts\optimum-cli export openvino --model models\models\Qwen--Qwen3-Embedding-0.6B\snapshots\master ^
  --trust-remote-code --task feature-extraction --weight-format fp16 models\Qwen3-Embedding-0.6B-ov
```

模型 config：hidden_size=1024，28 层，pooling_mode_lasttoken=true（官方）。

### NPU 关键踩坑（实测，务必遵守）

1. **必须静态 shape**：NPU 拒绝动态维度（`Bounds are not provided for shape [-9223372036854775808,...]`）。用 `ov.Core().read_model` + `model.reshape({input_ids:[1,512],attention_mask:[1,512]})` + `save_model` 生成静态 IR（`models/Qwen3-Embedding-0.6B-ov-static`），加载时 `dynamic_shapes=False`（否则 optimum 会 reshape 回 -1,-1）。
2. **必须 `NPU_COMPILER_TYPE=PLUGIN`**：默认 DRIVER 编译器对 Qwen3 fp16 **输出全零**（编译成功但推理结果恒 0，norm=0）。改 PLUGIN（compiler-in-plugin）后输出正确。tiny matmul 模型在 DRIVER 下正常 → 判定为 DRIVER 编译器对该模型的 bug，非硬件故障。
3. **pooling 用 mean 而非 last-token**：固定 512 左填充下，last-token（末位）隐藏态对所有文本塌缩到同一向量（cos≈1.0，无区分度）。mean pooling（按 attention_mask 加权平均）与长度无关，且与 HF fp32 参考向量 **cos≈1.0000**（逐向量比对），语义区分正常。

> 第 3 点根因排查：HF 原模型在 padlen≥20 时 last-token 也塌缩（cos=1.0），padlen=10 时 cos=0.25；mean pooling 在任意长度稳定（cos=0.4847）。NPU PLUGIN + mean 与 HF fp32 mean 逐向量 cos=1.0000，证明 NPU 计算图正确，问题仅在 last-token pooling 对填充长度敏感。生产用 mean pooling。

### 服务与验证

服务文件 `infra/spike/embed/server.py`（FastAPI + uvicorn，环境变量 `KH_EMBED_DEVICE=NPU`、`KH_EMBED_MODEL`、`KH_EMBED_MAXLEN=512`）。

```bat
.venv-embed\Scripts\python -m uvicorn infra.spike.embed.server:app --host 0.0.0.0 --port 8081
```

| 验证项 | 实测 |
| --- | --- |
| 启动编译 | NPU load+compile ~16–18s（首次） |
| /health | `{device:NPU, model:Qwen3-Embedding-0.6B, dim:1024}` |
| 输出 | 1024 维，L2 norm=1.0000 |
| 正确性 | NPU mean vs HF fp32 mean 逐向量 cos=1.0000 |
| 语义区分 | cos(检索,部署)=0.6316 > cos(检索,散步)=0.4862 > cos(部署,散步)=0.4623 ✓ |
| 单条延迟 | ~350ms（512 token 静态图） |
| 吞吐 | ~2.9 texts/s（batch=1 静态图，逐条推理） |
| OpenAI 兼容 | `/v1/embeddings`（object/data/index/embedding/usage/model）+ `/v1/models` ✓ |
| WSL 可达 | 容器经 `172.29.64.1:8081` 访问宿主机服务，实测 200 ✓ |

> 吞吐瓶颈：NPU 静态 batch=1，每条 ~350ms。万篇建库（假设每篇 20 chunk）≈ 20 万条 ≈ 19h。M1 可接受（离线建库）；如需提速可导出多 batch 静态图或 batch 调度，留待 M2 优化。

## 3. M1 lan profile（spike 通过后）

拓扑（`infra/compose.yml`，project `kh`，单 `lan` profile）：

| 组件 | 形态 | 端口 | 说明 |
| --- | --- | --- | --- |
| Caddy | 容器（入口反代） | `80/443 → :4000` | 局域网唯一入口，TLS 自签；转发 API/SSE/静态 |
| API | NestJS（apps/api） | 4000 | 鉴权/ACL/页面/搜索/RAG/审批；权限判定全在服务端 |
| Worker | BullMQ（apps/worker） | — | 解析/分块/嵌入/备份；经 `172.29.64.1:8081` 调宿主机嵌入 |
| PG | `kh-pg`（复用 spike A 镜像重命名） | 5432 | citext+pg_jieba+pgvector，`shared_preload_libraries=pg_jieba`，命名卷 `kh_pgdata` |
| Redis | 容器 | 6379 | 队列 + 会话；命名卷 `kh_redis` |
| MinIO | 容器 | 9000/9001 | 对象存储；M1 浏览器不直连，仅 API 中转 |
| 嵌入 | **宿主机进程**（非容器，NPU 在宿主机） | 8081 | `start-embed.ps1`，WSL 容器经 `172.29.64.1:8081` |
| 对话 Basalt | **宿主机进程**（Starter.exe 启动） | 8080 | API/Worker 经 `172.29.64.1:8080` |

要点：
- 运行期默认无外网出口；仅构建期允许联网（apt/pip/GitHub 走国内源或宿主机代理 `172.29.64.1:7897`）。
- 两个模型服务（8080/8081）是宿主机进程，随宿主机启动，**不进 compose**；compose 内以宿主机 IP 引用。对话模型经 Starter.exe GUI 启动，勿手工起 serve。
- Collab（4100）为 M2 实时协同预留，M1 不起。
- 备份：`pg_dump` + MinIO 桶镜像 + 加密密钥单独备份，写 `backups.manifest`（见设计 6.9）。
- 首次拉起顺序：`docker compose -p kh up -d pg redis` → 健康 → 宿主起 8080/8081 → `prisma migrate deploy` → `up -d api worker caddy`（对象存储用 S3 时另加 `--profile s3`，见第 5 节）。

> 详细分步待 M0 基座落地后补全（compose 文件、env 清单、迁移与种子脚本随代码入库）。

## 4. M0 工程基座（已落地并实库验证）

**包管理**：本机 Program Files 无写权限，`corepack enable` 建全局 shim 失败（EPERM）。改用 **`corepack pnpm@9.15.4 …` 直接调用**（已验证可用），`.npmrc` registry 指 `registry.npmmirror.com`。node 24 / npm 11 / git 2.46。

**workspace**：根 `pnpm-workspace.yaml`（apps/* packages/*）+ `tsconfig.base`（ES2022/NodeNext/strict）。成员 `@kh/shared`、`@kh/api`、`@kh/web`、`@kh/worker`。`pnpm -r typecheck` 全绿。

**Prisma 分层策略**（关键）：pgvector `vector(1024)`、`tsvector`、`citext`、`inet`、CHECK、部分唯一索引、HNSW/GIN、tsv 触发器 Prisma 不能原生表达 →
- `schema.prisma` 作 ORM 视图：多词字段 `@map` snake_case（与 DDL / 裸 SQL 对齐），`embedding`/`tsv` 用 `Unsupported`。
- 结构真源是手写迁移 `prisma/migrations/20261120000000_init/migration.sql`。
- **用 `prisma migrate deploy` 应用，勿用 `migrate dev`**（后者会因不识别原生索引/类型产生并试图回滚的漂移）。
- 依赖顺序注意：被引用表先建（`spaces` 先于 `invites`）。

**实库验证（复用 spike PG 临时库 kh_m0test，用后即删）**：
| 项 | 结果 |
| --- | --- |
| `migrate deploy` | 成功，22 张 M1 表建成 |
| 原生类型 | chunks.embedding=vector、tsv=tsvector、sessions.ip=inet、email/slug=citext |
| 索引 | HNSW + GIN + 部分唯一（pages slug / ingestion_jobs active）齐备 |
| 触发器 | 插入中文 chunk → tsv 自动 6 词元（jiebacfg）✓ |
| `prisma db seed`（tsx） | providers=2 / routes=2 / settings=5 / 管理员 Argon2id+UUIDv7 ✓ |

**运行期配置**：`apps/api/src/config/env.ts` 集中读取；模型服务默认 `http://172.29.64.1:{8080,8081}/v1`，嵌入 `qwen3-embedding-0.6b/1024/512`。env 清单见 `apps/api/.env.example`。CI：`.github/workflows/ci.yml`（corepack pnpm install + prisma generate + `-r typecheck` + `-r build`）。

**拉起顺序（M1-A 起完整栈）**：`cp .env.example .env` → `docker compose -p kh up -d pg`（可先 `docker tag kh-spike/pg16-vector-jieba:16 kh/pg16-vector-jieba:16` 免重建）→ 宿主起 8080/8081 → `prisma migrate deploy && pnpm --filter @kh/api exec prisma db seed` → `up -d redis api worker caddy`。
## 5. 解析器环境（M1-B.9，二进制抽取子进程）

Worker 用子进程调用 Python 抽取 docx/pdf/pptx，因此**解析器与 Node 同机**（不进容器，避免为一次性抽取再挂一层网络）。

**建立（WSL，仓库根）**：实测 `python3 -m venv .venv-parser` + 安装 20.1 s（清华源）。

```bash
python3 -m venv .venv-parser
.venv-parser/bin/pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r tools/parser/requirements.txt
```

钉定版本（`tools/parser/requirements.txt`）：pypdfium2 4.30.0 / pypdf 5.1.0 / cryptography 44.0.0 / python-docx 1.2.0 / python-pptx 1.0.2 / openpyxl 3.1.5；样本生成另加 reportlab 4.2.5。PDF 文本与栅格由 pypdfium2（PDFium）完成，加密判定与元数据走 pypdf，两者均为宽松许可（Apache-2.0 / BSD-3），不使用 AGPL 的 PyMuPDF。

**接线**：`ParserService` 缺省用仓库根 `.venv-parser/bin/python`（Windows 为 `Scripts\python.exe`），可用 `KH_PARSER_PY` 覆盖；`KH_PARSER_SCRIPT` 默认 `tools/parser/parse.py`；产物经 `KH_PARSER_TMP`（默认 `var/tmp`）临时目录，硬超时 `KH_PARSE_TIMEOUT_MS`（默认 600 s，SIGKILL）。`.venv-parser/` 已在 `.gitignore`，仓库不放二进制。

**自检**：`bash tools/parser/selftest.sh` → 20 项（页码、标题层级、表格、加密 PDF 终端错误、无文本层 `OCR_NEEDED`、超时与坏输入）。

**图片/扫描件识别（可选，缺省关）**：`KH_OCR=1` 后图片与 PDF 无文本层的页交给 RapidOCR，识别器装在**另一个**虚拟环境 `.venv-ocr`（`tools/ocr-eval/setup-env.sh`），由 `KH_OCR_PY` 指定；docx/pptx 仍走 `.venv-parser`（识别环境没装 python-docx/pptx）。预处理硬约束：最长边 2000、解码即限幅（JPEG `draft`／PDF 200 dpi）；单份最多识别 `KH_OCR_MAX_PAGES`（默认 50）页。**内存注意**：onnxruntime 需要 ≥12 GiB 虚拟地址空间，故开识别时解析器的 `RLIMIT_AS` 从 2 GiB 放到 16 GiB（实测峰值 RSS 650–780 MB），Worker 并发保持 1。**自检**：`bash tools/probe-ocr.sh`（离线 7 项）+ `KH_OCR_EXPECT=on bash tools/probe-ocr-live.sh`（在线端到端 3 项）。

**当前状态（2026-11-22 23:40 线上已开启）**：`tools/start-api.sh` 现在默认导出 `KH_OCR=1`、`KH_OCR_PY=<仓库>/.venv-ocr/bin/python`、`KH_OCR_MAX_PAGES=50`，即用该脚本重启 API/Worker 后识别在线生效（直接手起 Node 仍缺省关；`.env` 不再是开关来源）。复核：`probe-ocr.sh` **7/7 PASS**、`KH_OCR_EXPECT=on bash tools/probe-ocr-live.sh` **3/3 PASS**（扫描件免描述入库→正文可检索→`parsed=true`）。要临时关掉：重启前 `KH_OCR=0 bash tools/start-api.sh`，图片上传会回到 400 要 description（F-11 语义，`KH_OCR_EXPECT=off` 探针可验）。

**对象存储（决策 2026-11-22）**：缺省且长期缺省都是 `STORAGE_DRIVER=fs`（`var/objects`，键由 sha256 派生）。
- 依据：S3 驱动（`s3.storage.ts`，签名对拍 botocore + 真机 RustFS）已可用，但 **MinIO 服务端在本机取不到**——5 个国内镜像站分别 403/not found/需鉴权，`dl.min.io` 公开二进制返回 410 Gone（复测记录见 `tools/try-minio-images*.sh`，测试点 R-86）；而库内对象共 14 个 / 52 MB，任何"先写迁移器再切默认"的收益都为零。
- 因此 `infra/compose.yml` 的 `minio` 服务挂在 `profiles: ["s3"]` 下：默认 `docker compose up -d` 与文档里的拉起顺序都不会再引用取不到的镜像，需要时显式 `docker compose -p kh --profile s3 up -d minio`。
- 什么情况下改判：① 出现第二个要读同一批对象的主机/容器；② 桶侧生命周期或跨机备份成为硬需求；③ 单库对象量级到 GB×100 以上，`var/objects` 的目录遍历与本机磁盘成为瓶颈。
- 真要切的步骤：起一个可用的 S3 端点 → `PUT /{bucket}/` 预建桶（驱动永不自动建桶）→ `.env` 补 `MINIO_*` 与新端点 → **重传或按 `objects.storage_key` 逐条搬运**（键格式与驱动无关，fs 路径直接映射为桶内键；当前体量直接重传更省，无需迁移器）→ `STORAGE_DRIVER=minio` 起服务 → 复跑 `node tools/probe-s3-driver.mjs` 与 `bash apps/api/smoke-m.sh`。注意切驱动不会移动已有 fs 对象：未搬运的旧行下载 404、备份计入 `objects.skipped`。

## 6. ASR（语音转写）：判定与材料清理（2026-11-22）

**判定**：默认形态＝`sherpa-onnx` **paraformer-zh int8、CPU**，必须串 **silero VAD 分段**（长音频单次解码会重复/串行，CER 0.2934 → 分段 0.0169）。实测 CER 0.0472、关键词召回 80.9%、RTF 0.030（单线程仍有 10 倍实时）。接入形状照 OCR：缺省关 `KH_ASR=0`、独立 `.venv-asr`（`KH_ASR_PY` 指路）、解析器内存硬止保持 **2 GiB 不动**（paraformer 实测峰值 RSS 462 MiB 过档）。详见 `tools/asr-eval/README.md`。

**GPU 不接，无用材料已删**：
- 依据：whisper small CUDA float16 只比 CPU int8 快 1.13 倍（RTF 0.0975 vs 0.110），准确率无提升，显存 +1153 MiB，且首条音频有 RTF 1.49 的冷启动税；`int8_float16` 在 sm_120 上 `CUBLAS_STATUS_NOT_SUPPORTED`。另 whisper 本身也不接（`RLIMIT_AS=2 GiB` 起不来、随机繁体污染简体检索）。
- 已删/已卸：`.venv-asr` 内 `nvidia-cublas-cu12==12.4.2.65` 已 `pip uninstall`（回收 537 MB，`requirements.lock.txt` 重生成后无 nvidia 行）；`check-cublas-speed.sh` 已删除；`setup-env.sh` 移除 GPU 装库块，只留"重跑 GPU 腿需先装回轮子"的注释。
- 保留但改为可复现态：`run-m3.sh` 保留（README 的 M-3 表由它复现），`LD_LIBRARY_PATH` 改为**目录存在才导出**，缺轮子时打印提示而非直接报错。
- 复跑 GPU 腿的步骤：`.venv-asr/bin/pip install -i https://pypi.tuna.tsinghua.edu.cn/simple nvidia-cublas-cu12==12.4.2.65` → `bash tools/asr-eval/run-m3.sh`（跑前留 8080/8081 显存余量）。

**自检**：`bash tools/asr-eval/setup-env.sh`（幂等重建）→ `bash tools/asr-eval/download-models.sh`（权重续传）→ `bash tools/probe-asr-env.sh`（A-01…A-10，**10/10 PASS**，A-03 断言 lock 为 10 行、含 `av==17.1.0`、无 nvidia）。

### 6.1 线上接线（2026-11-22 23:40，已开启）

- **开关**：`tools/start-api.sh` 缺省导出 `KH_ASR=1`、`KH_ASR_PY=<仓库>/.venv-asr/bin/python`、`KH_ASR_MAX_SECONDS=3600`；`env.parser.asr` 仍是唯一闸门（手起 Node 缺省关）。`.env.example` 有对应键说明。
- **格式**：wav/mp3/m4a/aac/flac/ogg/opus/webm。解码走 `av`（PyAV 17.1.0，自带 FFmpeg），WSL 不需要系统 ffmpeg；统一重采样 16 kHz 单声道。
- **流程**：`parse.py --asr` → silero VAD 切段（threshold 0.5 / min_silence 0.5 s / min_speech 0.25 s / max_speech 25 s）→ paraformer-zh int8 单线程 → 每段一页，正文前缀 `[mm:ss–mm:ss]`；`meta` 记 `duration_s / segments / speech_s / asr_ms / engine="paraformer-zh-int8"`。`RLIMIT_AS` 保持 **2 GiB**（实测 hwm 462 MiB），与 OCR 的 16 GiB 互不影响。
- **入库语义**：`upload.util.ts` 在 `KH_ASR=1` 时把音频记为 `asr-paraformer`（不再是 `description-only`），因此**音频免描述上传**；转写正文进入既有分块/嵌入/检索链路，搜索页与问答可用。
- **容量**：`KH_ASR_MAX_SECONDS` 超限为终端错误 `ASR_TOO_LONG`（不重试）；VAD 只把语音段送识别，静音多不拖时长。
- **检索/预览**：`PAGE_KINDS` 新增 `audio`（`KIND_MIME_PATTERNS.audio=["audio/%"]`）；意图词表 `录音|音频文件|语音文件|通话录音|会议录音|播客|录音文件`（裸"语音"不映射，避免正文词误筛）。阅读区音频走浏览器原生播放器（`<audio controls>`，`isPreviewable` 放行 `audio/*`），文件页只播原音、正文不进阅读区（与 PDF/图片一致，识别文本走检索）。
- **失败模式**：权重缺失 `ASR_MODEL_MISSING`、PyAV 缺失 `ASR_ENV_MISSING`、转写为空 `ASR_EMPTY` 警告（页面仍入库）；`ONNX` 设备发现告警不影响 CPU 推理。已入库的历史音频不会自动补转写，需 `POST /jobs/:id/retry`。
- **探针**：`bash tools/probe-asr.sh`（离线 S-01…S-06：开关语义/出文/时间戳/m4a/超长拒绝/docx 回归，**6/6 PASS**）；`KH_ASR_EXPECT=on bash tools/probe-asr-live.sh`（在线 L-01…L-05：免描述入库→`物理电路板` 可检索→引擎记账→`kind=audio` 过滤→音频预览 **200 audio/wav**，**5/5 PASS**）；`KH_ASR_EXPECT=off` 时验"未开仍要 description"。
- **实测（T1_rgmii.wav，17.52 s）**：2 段 / 96 字 / `asr_ms=2226`；在线从上传到 `parsed=true` 约 3–5 s。

**未做**：真实录音语料与人工转写（用户决定以后再说，合成 TTS 金标仍是现口径）；识别结果的分段级编辑/校对 UI；说话人分离。
