# Knowledge Hub

[简体中文](README.md) | English

A self-hosted knowledge-base wiki: turn notes, uploaded files and web clippings into **searchable, citable, permission-aware** knowledge, and answer questions with local or remote LLMs.

Built for individuals and small teams, designed to run on a LAN by default. Chat, embedding and reranking models can all run locally; cloud models and public publishing require approval workflows.

> Development disclosure: this project was built with substantial AI Agent assistance — requirements breakdown, coding, test scripts, documentation and troubleshooting. Human maintainers own design decisions, code review and acceptance. See [Acknowledgements](#acknowledgements) for the models and engines involved.

## Features

- **Ingestion**: Markdown notes, chunked resumable uploads, web clippings (Readability cleanup + original snapshot)
- **Parsing**: PDF / PPTX / DOCX text extraction, optional image and scanned-document OCR, audio/video transcription
- **Hybrid retrieval**: keyword + vector recall fused with RRF, Cross-Encoder reranking, no-answer gate
- **RAG Q&A**: whole-library and in-document Q&A over SSE, citation-by-citation verification and re-authorization on every turn
- **Permissions**: space-level ACL enforced server-side; invite-only registration; approval center for cloud models and public publishing
- **Knowledge graph**: document and knowledge-point graphs, publish-version isolation, dual-user ACL verified
- **Preview**: images, PDF, Office documents, CSV, audio, clipped articles, mermaid, drawio and 3D models (glb / gltf / obj / stl / ply; automatic Canvas2D fallback without WebGL2)
- **Three UIs**: Simple `/simple`, Workbench `/`, Admin `/admin`, sharing one API, session and ACL layer
- **Operations**: health checks, queue-backlog probes, backup and restore drills, retention cleanup, recycle bin
- **Mobile**: `/api/v1` + OpenAPI, device tokens, chunked upload, SSE resume, offline snapshots and change feed; Android app source in `apps/android`

## Screenshots

> Captured from a local demo instance; contents are sample data.

| Ask the knowledge base directly | Workspace: tree, preview and AI Q&A |
| --- | --- |
| <img src="assets/screenshots/ask.png" alt="Ask the knowledge base" width="100%"> | <img src="assets/screenshots/workspace.png" alt="Workspace" width="100%"> |

| Knowledge graph | Space management |
| --- | --- |
| <img src="assets/screenshots/graph.png" alt="Knowledge graph" width="100%"> | <img src="assets/screenshots/spaces.png" alt="Space management" width="100%"> |

| Model route parameters |
| --- |
| <img src="assets/screenshots/routes.png" alt="Model route parameters" width="100%"> |

## Architecture

```mermaid
flowchart LR
  subgraph C["Clients"]
    W["Web SPA<br/>React"]
    M["Android App<br/>Kotlin + Compose"]
  end
  A["NestJS API :4000<br/>auth / ACL / SSE / OpenAPI"]
  Q["BullMQ Worker<br/>parsing / indexing / crawling / backup"]
  P[("PostgreSQL 16<br/>pgvector + pg_jieba")]
  R[("Redis 7<br/>queues / cache")]
  S["Object storage<br/>local fs / S3"]
  L["Model services<br/>OpenAI-compatible"]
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

- API and Worker share the same business services and ACL; parsing, chunking, embedding, crawling and backup run asynchronously in the Worker.
- Indexing uses a "staging version + flip on completion" scheme, so retrieval keeps reading the old version during rebuilds.
- The model side only depends on OpenAI-compatible endpoints, so local engines and cloud providers are interchangeable behind approval.
- Object storage defaults to the local filesystem; any S3-compatible endpoint can be swapped in without behavior changes.

## Parsing and indexing pipeline

```mermaid
flowchart TB
  U["Uploads / notes / web clippings"] --> J["BullMQ jobs"]
  J --> X["Parse<br/>PDF / Office / web<br/>optional OCR / ASR"]
  X --> K["Chunk"]
  K --> E["Embed<br/>1024-dim"]
  E --> T["Write staging index version"]
  T --> F["Flip on completion<br/>retrieval reads the new version"]
```

## Retrieval and Q&A flow

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant A as API
  participant D as PG / Redis
  participant M as Rerank / generation services
  U->>A: Question (SSE)
  A->>D: Sparse + vector recall
  D-->>A: Candidate chunks (ACL-filtered)
  A->>M: Cross-Encoder rerank after RRF fusion
  M-->>A: Ranked results
  A->>M: Grounded generation
  M-->>A: Streaming tokens
  A-->>U: Output after per-citation verification
```

## Technology stack

| Layer | Choices |
| --- | --- |
| Frontend | React 18, TypeScript, Vite; three.js (3D preview), mermaid, diagrams.net viewer (offline assets) |
| Backend | NestJS, Prisma, BullMQ, SSE; `/api/v1` versioning and OpenAPI |
| Data | PostgreSQL 16 + pgvector (vectors) + pg_jieba (Chinese segmentation), Redis 7 |
| Models | Any OpenAI-compatible endpoint: chat, embeddings (1024-dim), Cross-Encoder rerank, optional STS |
| Parsing | Python subprocesses: pypdfium2 / pypdf / python-docx / python-pptx / openpyxl; optional RapidOCR and paraformer-zh ASR |
| Mobile | Kotlin + Jetpack Compose; Gradle 8.11.1 |
| Tooling | pnpm workspace, Node >= 22, Docker Compose, GitHub Actions (typecheck / build) |

## Repository layout

```text
knowledge-hub/
├─ apps/
│  ├─ api/      NestJS API + Prisma; Worker entry in the same package (src/worker-main.ts)
│  ├─ web/      React SPA (Simple / Workbench / Admin shells)
│  ├─ android/  Android client (Kotlin + Compose; APKs are not tracked)
│  ├─ worker/   M0 placeholder package (not yet split into its own process)
│  └─ collab/   Real-time collaboration (reserved, not implemented)
├─ packages/
│  └─ shared/   Shared types, interface contracts, constants
├─ infra/       Docker Compose, custom PG image, Caddy, deployment notes
└─ tools/       Probes (probe-*), parsers, viewer-asset builds and evaluation scripts
```

## Getting started

### 1. Prerequisites

- Node.js >= 22, pnpm 9.15.4
- Docker + Compose
- An OpenAI-compatible chat service and embedding service (local engine or remote API)

### 2. Start infrastructure

The custom PG image bundles pgvector and pg_jieba; the first build needs to pull `postgres:16-bookworm`. If the build needs a proxy, set `HOST_PROXY` in `infra/.env`.

```bash
cd infra
cp .env.example .env          # change the database and MinIO credentials
docker compose -p kh --env-file .env up -d pg redis
```

### 3. Install and initialize the database

```bash
pnpm install
cp apps/api/.env.example apps/api/.env     # required changes are listed in the next section
pnpm --filter @kh/api prisma:generate
pnpm --filter @kh/api prisma:deploy
pnpm --filter @kh/api prisma:seed          # default providers, routes, system settings and bootstrap admin
```

### 4. Run

```bash
pnpm --filter @kh/api dev        # API      http://127.0.0.1:4000
pnpm --filter @kh/api dev:worker # Worker   parsing / indexing / crawling / backup
pnpm --filter @kh/web dev        # Web      http://127.0.0.1:5173 (proxies /api/v1)
```

With only the API running, the UI works, but uploads and notes are not parsed or indexed.

### 5. First login

Sign in with `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` and **change the password immediately**. The bootstrap admin is created only once, when the database has no admins.

### Model services

```dotenv
CHAT_BASE_URL=http://<model-host>:8080/v1
CHAT_MODEL=<chat-model>
EMBED_BASE_URL=http://<model-host>:8081/v1
EMBED_MODEL=qwen3-embedding-0.6b
EMBED_DIM=1024
```

Embedding dimensions must match the model; after switching embedding models, rebuild the whole index. If reranking is unconfigured, times out or fails, the fused results are kept and Q&A is not blocked.

## Configuration

See [apps/api/.env.example](apps/api/.env.example) and [infra/.env.example](infra/.env.example) for the full annotated list.

| Group | Key settings | Notes |
| --- | --- | --- |
| Database | `DATABASE_URL` | PG16 + pgvector + pg_jieba |
| Sessions | `APP_SECRET`, `SESSION_TTL_DAYS` | `APP_SECRET` as 32 random hex bytes |
| Storage | `STORAGE_DRIVER`, `STORAGE_FS_ROOT`, `MAX_UPLOAD_BYTES` | Defaults to `fs`; `minio` requires a pre-created bucket |
| Models | `CHAT_*`, `EMBED_*`, `RAG_RERANK_*` | All OpenAI-compatible; reranking can be disabled |
| Parsing | `KH_PARSER_*`, `KH_OCR`, `KH_ASR` | OCR / ASR off by default; need the matching Python environment |
| Retrieval | `SEARCH_SPARSE_ALGO`, `RAG_TOTAL_DEADLINE_MS` | Sparse path defaults to BM25 |
| Knowledge graph | `KH_KNOWLEDGE` and `KH_KNOWLEDGE_*` | Enabled by default, can be disabled entirely |
| Bootstrap admin | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | Created on first start; change the password right away |

### Security notes

- Defaults target a **LAN**. For internet-facing deployments, put the service behind a TLS reverse proxy, set `KH_TRUSTED_PROXY_CIDRS` explicitly before trusting `X-Forwarded-For`, and keep login rate limiting enabled.
- Replace every `change_me_*` placeholder before deployment, especially the database password, `APP_SECRET` and the bootstrap admin password.
- Authorization is evaluated server-side only; hiding UI entries is never treated as access control.

## Testing and verification

```bash
pnpm typecheck    # whole-repo tsc
pnpm build        # whole-repo build (including production Web bundle)
```

`tools/probe-*` are end-to-end probes against a **running instance**, covering retrieval, Q&A, ACL, uploads, crawling, approvals, preview, mobile contracts and operations endpoints. Most probes need an admin test account and create their own test pages, which they clean up afterwards. The default password in the scripts is a placeholder; override it via environment variables or a real bootstrap admin account. Examples:

```bash
node tools/probe-3d-ui.mjs
node tools/probe-clip-modes.mjs
bash tools/probe-m2-freeze.sh
```

## Documentation

- [infra/DEPLOYMENT.md](infra/DEPLOYMENT.md) — environment setup, PG image, embedding services and deployment steps

## Status

- M1 loop complete: ingestion → parsing and chunking → indexing → ACL-filtered retrieval → cited Q&A → backup.
- M2 mobile: `/api/v1`, OpenAPI, device sessions, SSE resume and offline-sync contracts implemented and regression-tested; the Android app source lives in `apps/android`, APKs are not tracked and are distributed by the deployment's `releases/android` (`latest.json` + APK).
- Real-time collaboration (`apps/collab`) is a reserved directory and not implemented yet.

## Acknowledgements

### Open-source projects

This project stands on the shoulders of these excellent open-source projects:

| Area | Projects |
| --- | --- |
| Infrastructure | [PostgreSQL](https://www.postgresql.org/), [pgvector](https://github.com/pgvector/pgvector), [pg_jieba](https://github.com/jaiminpan/pg_jieba), [Redis](https://redis.io/), [MinIO](https://min.io/), [Caddy](https://caddyserver.com/), [Docker](https://www.docker.com/) |
| Backend | [NestJS](https://nestjs.com/), [Prisma](https://www.prisma.io/), [BullMQ](https://docs.bullmq.io/), [OpenAPI / Swagger](https://swagger.io/), [Readability](https://github.com/mozilla/readability), [jsdom](https://github.com/jsdom/jsdom), [sanitize-html](https://github.com/apostrophecms/sanitize-html), [Turndown](https://github.com/mixmark-io/turndown), [Mammoth](https://github.com/mwilliamson/mammoth.js) |
| Frontend and preview | [React](https://react.dev/), [Vite](https://vite.dev/), [TypeScript](https://www.typescriptlang.org/), [three.js](https://threejs.org/), [Mermaid](https://mermaid.js.org/), [diagrams.net / drawio](https://www.drawio.com/), [KaTeX](https://katex.org/), [markdown-it](https://github.com/markdown-it/markdown-it) |
| Mobile | [Kotlin](https://kotlinlang.org/), [Jetpack Compose](https://developer.android.com/compose), [Gradle](https://gradle.org/) |
| Parsing and transcription | [pypdfium2](https://github.com/pypdfium2-team/pypdfium2) (PDFium), [pypdf](https://github.com/py-pdf/pypdf), [python-docx](https://github.com/python-openxml/python-docx), [python-pptx](https://github.com/scanny/python-pptx), [openpyxl](https://openpyxl.readthedocs.io/), [RapidOCR](https://github.com/RapidAI/RapidOCR), [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), [Paraformer](https://github.com/modelscope/FunASR), [Silero VAD](https://github.com/snakers4/silero-vad) |
| Retrieval and models | [Qwen3-Embedding](https://github.com/QwenLM/Qwen3-Embedding), [BAAI BGE Reranker](https://github.com/FlagOpen/FlagEmbedding), [Jina ColBERT](https://huggingface.co/jinaai/jina-colbert-v2) (STS experiments), [OpenVINO](https://github.com/openvinotoolkit/openvino) |
| Tooling | [pnpm](https://pnpm.io/), [Node.js](https://nodejs.org/), [GitHub Actions](https://github.com/features/actions) |

Provenance, versions, modifications and licenses for bundled third-party assets (drawio, Mermaid, KaTeX, markdown-it, three.js, Gradle Wrapper) are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); all other dependencies are covered by their own licenses.

### AI Agents and models

A large share of this project's development was carried out with AI Agent assistance: requirement breakdown, implementation, test scripts, documentation and troubleshooting all involved agents, while humans owned architecture trade-offs, code review and final acceptance. Thanks to the following models and inference services:

- **Qwen** series (including Qwen3-Embedding)
- **DeepSeek** series
- **Basalt** inference service
- **Bonsai 2.5-27B** and other local models

They were invaluable for coding, review, retrieval evaluation and the local inference stack. All AI-generated output is subject to human review and automated tests; please report issues via GitHub Issues.

## License

Licensed under the [Apache License 2.0](LICENSE). Third-party components and assets are attributed in [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The optional MinIO object store runs as a separate container (AGPL-3.0, unmodified, off by default); Redis is pinned to 7.2 (BSD-3-Clause) rather than 7.4+, which switched to RSALv2/SSPL.
