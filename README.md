# Knowledge Hub

简体中文 | [English](README.en.md)

自托管的知识库 Wiki：把笔记、上传文件与网页剪藏沉淀成**可检索、可引用、可分权**的知识，并用本地或远端大模型完成检索问答。

面向个人与小团队，默认在局域网内运行；对话、嵌入、重排模型都可以跑在本机，云端模型与公开发布必须走审批。

> 开发方式声明：本项目的实现大量借助 AI Agent 辅助完成——从需求拆解、编码、测试脚本到文档与排障。设计取舍、代码审查与验收由人工负责。所用模型与引擎见[致谢](#致谢)。

## 功能

- **接入**：Markdown 笔记、文件上传（分片直传、断点续传）、网页剪藏（Readability 清洗 + 原文快照）
- **解析入库**：PDF / PPTX / DOCX 文本抽取，可选图片与扫描件 OCR、音视频转写
- **混合检索**：关键词 + 向量多路召回，RRF 融合后 Cross-Encoder 重排，带无答案门禁
- **RAG 问答**：全库问答与文档内问答，SSE 流式输出，引用逐条校验并在每次对话时重新鉴权
- **权限**：空间级 ACL 全部在服务端判定；邀请制注册；审批中心（云端模型、公开发布）
- **知识图谱**：文档图谱与知识点图谱，发布版本隔离，双用户 ACL 已验证
- **预览**：图片、PDF、Office 文档、CSV、音频、剪藏正文、mermaid、drawio、三维模型（glb / gltf / obj / stl / ply；无 WebGL2 的设备自动降级为 Canvas2D 轻量预览）
- **三套界面**：简洁 `/simple`、工作台 `/`、管理 `/admin`，共用同一套 API、会话与 ACL
- **运维**：健康检查、队列积压探测、备份与恢复演练、保留期清理、回收站
- **移动端**：`/api/v1` + OpenAPI、设备令牌、分片上传、SSE 续传、离线快照与变更流；安卓 App 源码在 `apps/android`

## 界面预览

> 截图来自本地演示环境，内容为示例数据。

| 直接向知识库提问 | 工作台：目录、预览与 AI 问答 |
| --- | --- |
| <img src="assets/screenshots/ask.png" alt="直接向知识库提问" width="100%"> | <img src="assets/screenshots/workspace.png" alt="工作台" width="100%"> |

| 知识图谱 | 空间管理 |
| --- | --- |
| <img src="assets/screenshots/graph.png" alt="知识图谱" width="100%"> | <img src="assets/screenshots/spaces.png" alt="空间管理" width="100%"> |

| 模型路由参数 |
| --- |
| <img src="assets/screenshots/routes.png" alt="路由参数" width="100%"> |

## 架构

```mermaid
flowchart LR
  subgraph C["客户端"]
    W["Web SPA<br/>React"]
    M["Android App<br/>Kotlin + Compose"]
  end
  A["NestJS API :4000<br/>鉴权 / ACL / SSE / OpenAPI"]
  Q["BullMQ Worker<br/>解析 / 索引 / 抓取 / 备份"]
  P[("PostgreSQL 16<br/>pgvector + pg_jieba")]
  R[("Redis 7<br/>队列 / 缓存")]
  S["对象存储<br/>本地 fs / S3"]
  L["模型服务<br/>OpenAI 兼容"]
  W --> A
  M --> A
  A --> P
  A --> R
  Q --> P
  Q --> R
  Q --> S
  A --> L
  Q --> L
```

- API 与 Worker 共用同一套业务服务与 ACL；解析、分块、嵌入、抓取、备份都在 Worker 异步执行。
- 索引采用「暂存版本 + 完成翻转」，重建期间检索仍读旧版本。
- 模型侧只依赖 OpenAI 兼容接口，因此本地引擎与云端供应商可以互换，替换走审批即配置。
- 对象存储默认本地文件系统；需要时切换任意 S3 兼容端点，行为不变。

## 解析与索引流水线

```mermaid
flowchart TB
  U["上传 / 笔记 / 网页剪藏"] --> J["BullMQ 任务"]
  J --> X["解析<br/>PDF / Office / 网页<br/>可选 OCR / ASR"]
  X --> K["分块"]
  K --> E["嵌入<br/>1024 维"]
  E --> T["写入暂存索引版本"]
  T --> F["完成后翻转<br/>检索改读新版本"]
```

## 检索与问答链路

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant A as API
  participant D as PG / Redis
  participant M as 重排 / 生成服务
  U->>A: 提问（SSE）
  A->>D: 稀疏召回 + 向量召回
  D-->>A: 候选块（按 ACL 过滤）
  A->>M: RRF 融合后 Cross-Encoder 重排
  M-->>A: 排序结果
  A->>M: 带引用生成
  M-->>A: 流式 token
  A-->>U: 引用逐条校验后输出
```

## 技术栈

| 层 | 选型 |
| --- | --- |
| 前端 | React 18、TypeScript、Vite；three.js（三维预览）、mermaid、diagrams.net viewer（离线资产） |
| 后端 | NestJS、Prisma、BullMQ、SSE；`/api/v1` 版本化与 OpenAPI |
| 数据 | PostgreSQL 16 + pgvector（向量）+ pg_jieba（中文分词）、Redis 7 |
| 模型 | 任意 OpenAI 兼容端点：对话、嵌入（1024 维）、Cross-Encoder 重排、可选 STS |
| 解析 | Python 子进程：pypdfium2 / pypdf / python-docx / python-pptx / openpyxl；可选 RapidOCR 与 paraformer-zh ASR |
| 移动端 | Kotlin + Jetpack Compose；Gradle 8.11.1 |
| 工程 | pnpm workspace、Node ≥ 22、Docker Compose、GitHub Actions（typecheck / build） |

## 目录结构

```text
knowledge-hub/
├─ apps/
│  ├─ api/      NestJS API + Prisma；Worker 入口在同包 src/worker-main.ts
│  ├─ web/      React SPA（简洁 / 工作台 / 管理三套 Shell）
│  ├─ android/  安卓客户端（Kotlin + Compose；安装包不入库）
│  ├─ worker/   M0 占位包（独立进程化尚未拆分）
│  └─ collab/   实时协同（预留，尚未实现）
├─ packages/
│  └─ shared/   共享类型、接口契约、常量
├─ infra/       Docker Compose、自定义 PG 镜像、Caddy、部署记录
└─ tools/       探针（probe-*）、解析器、预览资产构建与评测脚本
```

## 快速开始

### 1. 前置

- Node.js ≥ 22，pnpm 9.15.4
- Docker + Compose
- 一个 OpenAI 兼容的对话服务与嵌入服务（本地引擎或远端 API 均可）

### 2. 启动基础设施

自定义 PG 镜像内置 pgvector 与 pg_jieba，首次构建需要能拉取 `postgres:16-bookworm`；构建时若需要代理，在 `infra/.env` 里设置 `HOST_PROXY`。

```bash
cd infra
cp .env.example .env          # 修改数据库与 MinIO 口令
docker compose -p kh --env-file .env up -d pg redis
```

### 3. 安装与建库

```bash
pnpm install
cp apps/api/.env.example apps/api/.env     # 必须修改的项见下节
pnpm --filter @kh/api prisma:generate
pnpm --filter @kh/api prisma:deploy
pnpm --filter @kh/api prisma:seed          # 默认 Provider、路由、系统参数与引导管理员
```

### 4. 启动

```bash
pnpm --filter @kh/api dev        # API      http://127.0.0.1:4000
pnpm --filter @kh/api dev:worker # Worker   解析 / 索引 / 抓取 / 备份
pnpm --filter @kh/web dev        # Web      http://127.0.0.1:5173（已反代 /api/v1）
```

只启动 API 不启动 Worker 时，页面可用，但上传与笔记不会解析、不会进索引。

### 5. 首次登录

用 `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` 登录，**立即修改口令**。引导管理员只在数据库无管理员时创建一次。

### 模型服务

```dotenv
CHAT_BASE_URL=http://<model-host>:8080/v1
CHAT_MODEL=<chat-model>
EMBED_BASE_URL=http://<model-host>:8081/v1
EMBED_MODEL=qwen3-embedding-0.6b
EMBED_DIM=1024
```

嵌入维度必须与模型一致；更换嵌入模型后需要重建全库索引。重排未配置、超时或失败时自动保留融合结果，不阻塞问答。

## 配置

完整清单与注释见 [apps/api/.env.example](apps/api/.env.example) 与 [infra/.env.example](infra/.env.example)。

| 分组 | 关键项 | 说明 |
| --- | --- | --- |
| 数据库 | `DATABASE_URL` | PG16 + pgvector + pg_jieba |
| 会话 | `APP_SECRET`、`SESSION_TTL_DAYS` | `APP_SECRET` 用 32 字节随机 hex |
| 存储 | `STORAGE_DRIVER`、`STORAGE_FS_ROOT`、`MAX_UPLOAD_BYTES` | 默认 `fs`；切 `minio` 需预建桶 |
| 模型 | `CHAT_*`、`EMBED_*`、`RAG_RERANK_*` | 全部 OpenAI 兼容；重排可关 |
| 解析 | `KH_PARSER_*`、`KH_OCR`、`KH_ASR` | OCR / ASR 默认关闭，开启需对应 Python 环境 |
| 检索 | `SEARCH_SPARSE_ALGO`、`RAG_TOTAL_DEADLINE_MS` | 稀疏路默认 BM25 |
| 知识图谱 | `KH_KNOWLEDGE` 及 `KH_KNOWLEDGE_*` | 默认开启，可整体停用 |
| 引导管理员 | `BOOTSTRAP_ADMIN_EMAIL`、`BOOTSTRAP_ADMIN_PASSWORD` | 首次启动创建，登录后立即改密 |

### 安全提示

- 默认配置面向**局域网**。公网部署请置于 TLS 反向代理之后，显式设置 `KH_TRUSTED_PROXY_CIDRS` 再信任 `X-Forwarded-For`，并保持登录限流开启。
- 部署前必须替换所有 `change_me_*` 占位值，尤其是数据库口令、`APP_SECRET` 与引导管理员口令。
- 权限判定只在服务端进行，前端隐藏入口不作为授权手段。

## 测试与验证

```bash
pnpm typecheck    # 全仓 tsc
pnpm build        # 全仓构建（含 Web 生产打包）
```

`tools/probe-*` 是面向**运行中实例**的端到端探针，覆盖检索、问答、ACL、上传、抓取、审批、预览、移动契约与运维接口。多数探针需要管理员测试账号，并会自建测试页面后清理。脚本内默认口令为占位值，运行前需用环境变量或实际引导管理员账号覆盖。示例：

```bash
node tools/probe-3d-ui.mjs
node tools/probe-clip-modes.mjs
bash tools/probe-m2-freeze.sh
```

## 文档

- [infra/DEPLOYMENT.md](infra/DEPLOYMENT.md) — 环境搭建、PG 镜像、嵌入服务与部署步骤

## 当前状态

- M1 闭环已完成：接入 → 解析分块 → 索引 → 权限过滤检索 → 带引用问答 → 备份。
- M2 移动端：`/api/v1`、OpenAPI、设备会话、SSE 续传与离线同步契约已实现并通过回归；安卓 App 源码见 `apps/android`，安装包不入库，由部署端 `releases/android`（`latest.json` + APK）分发。
- 实时协同（`apps/collab`）为预留目录，尚未实现。

## 致谢

### 开源项目

本项目建立在这些优秀开源项目之上：

| 类别 | 项目 |
| --- | --- |
| 基础设施 | [PostgreSQL](https://www.postgresql.org/)、[pgvector](https://github.com/pgvector/pgvector)、[pg_jieba](https://github.com/jaiminpan/pg_jieba)、[Redis](https://redis.io/)、[MinIO](https://min.io/)、[Caddy](https://caddyserver.com/)、[Docker](https://www.docker.com/) |
| 后端 | [NestJS](https://nestjs.com/)、[Prisma](https://www.prisma.io/)、[BullMQ](https://docs.bullmq.io/)、[OpenAPI / Swagger](https://swagger.io/)、[Readability](https://github.com/mozilla/readability)、[jsdom](https://github.com/jsdom/jsdom)、[sanitize-html](https://github.com/apostrophecms/sanitize-html)、[Turndown](https://github.com/mixmark-io/turndown)、[Mammoth](https://github.com/mwilliamson/mammoth.js) |
| 前端与预览 | [React](https://react.dev/)、[Vite](https://vite.dev/)、[TypeScript](https://www.typescriptlang.org/)、[three.js](https://threejs.org/)、[Mermaid](https://mermaid.js.org/)、[diagrams.net / drawio](https://www.drawio.com/)、[KaTeX](https://katex.org/)、[markdown-it](https://github.com/markdown-it/markdown-it) |
| 移动端 | [Kotlin](https://kotlinlang.org/)、[Jetpack Compose](https://developer.android.com/compose)、[Gradle](https://gradle.org/) |
| 解析与转写 | [pypdfium2](https://github.com/pypdfium2-team/pypdfium2)（PDFium）、[pypdf](https://github.com/py-pdf/pypdf)、[python-docx](https://github.com/python-openxml/python-docx)、[python-pptx](https://github.com/scanny/python-pptx)、[openpyxl](https://openpyxl.readthedocs.io/)、[RapidOCR](https://github.com/RapidAI/RapidOCR)、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)、[Paraformer](https://github.com/modelscope/FunASR)、[Silero VAD](https://github.com/snakers4/silero-vad) |
| 检索与模型 | [Qwen3-Embedding](https://github.com/QwenLM/Qwen3-Embedding)、[BAAI BGE Reranker](https://github.com/FlagOpen/FlagEmbedding)、[Jina ColBERT](https://huggingface.co/jinaai/jina-colbert-v2)（STS 实验）、[OpenVINO](https://github.com/openvinotoolkit/openvino) |
| 工程工具 | [pnpm](https://pnpm.io/)、[Node.js](https://nodejs.org/)、[GitHub Actions](https://github.com/features/actions) |

随仓库分发的第三方资产（drawio、Mermaid、KaTeX、markdown-it、three.js、Gradle Wrapper）的来源、版本、修改与许可证声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；其余依赖以各自项目的许可证为准。

### AI Agent 与模型

本项目的开发流程大量采用 AI Agent 辅助完成：需求拆解、代码实现、测试脚本、文档撰写与故障排查都有 Agent 深度参与，人工负责架构取舍、代码评审与最终验收。感谢以下模型与推理服务的支持：

- **Qwen** 系列（通义千问，含 Qwen3-Embedding）
- **DeepSeek** 系列
- **Basalt** 推理服务
- **Bonsai 2.5-27B** 等本地模型

它们在编码、评审、检索评测与本地推理链路的搭建中提供了重要帮助。AI 生成的产出均经过人工审查与自动化测试把关，欢迎通过 Issue 反馈问题。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。第三方组件与资产来源见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。可选的 MinIO 对象存储以独立容器运行（AGPL-3.0，未修改，默认不启用）；Redis 固定 7.2（BSD-3-Clause），不使用 7.4 起改为 RSALv2/SSPL 的版本。
