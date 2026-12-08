# 第三方组件与资产声明

本项目以 Apache License 2.0 发布（见 [LICENSE](LICENSE)）。本文件分两部分说明：随源码分发的第三方组件与资产（下文表格与附录），以及仅由包管理器 / 容器镜像安装、不随仓库分发的运行时依赖与可选服务。未在此列出的 npm/Maven 依赖以 `package.json`、`pnpm-lock.yaml`、`*.gradle.kts` 中声明的版本与许可证为准。

| 组件 | 版本/来源 | 许可证 | 位置 |
| --- | --- | --- | --- |
| diagrams.net (drawio) | viewer.diagrams.net 现网资产，经 `tools/build-drawio-subset.mjs` 裁剪与补丁 | Apache-2.0 | `apps/web/public/viewer-assets/drawio/` |
| Mermaid | 12.3.0 官方 UMD（web）；安卓端同源打包 | MIT | `apps/web/public/viewer-assets/mermaid/mermaid.min.js`；`apps/android/feature/reader/src/main/assets/reader/vendor/mermaid/` |
| KaTeX | 0.19.1（含字体） | 代码 MIT；字体 SIL OFL 1.1 | `apps/android/feature/reader/src/main/assets/reader/vendor/katex/` |
| markdown-it | 压缩分发版 | MIT | `apps/android/feature/reader/src/main/assets/reader/vendor/markdown-it.min.js` |
| three.js 及官方 loader | 0.187.0 | MIT | `apps/android/feature/reader/src/main/assets/mesh/`（随附上游 LICENSE）；web 端经 npm 依赖打包 |
| Gradle Wrapper | 8.11.1 | Apache-2.0 | `apps/android/gradle/wrapper/` |

## 修改说明

- drawio：仅做子集裁剪与启动路径补丁（具体改动记录在 `tools/viewer-assets.lock.json` 与 `tools/build-drawio-subset.mjs`）；未修改其许可证与版权声明。
- Mermaid：官方 UMD 原样分发，未修改。
- 其余组件均为原样分发。

## 运行时依赖与可选服务（不随仓库分发）

以下组件由包管理器或容器镜像获取，仓库只保存版本声明，不包含其二进制或源码。许可证以上游声明为准；⚠ 标记表示有额外义务或用途限制。npm 依赖的完整清单见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)（由 `pnpm licenses list --prod` 生成）。安卓源码构建依赖见各 `*.gradle.kts`（APK 不入库）。

### Python 解析 / OCR / ASR

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| pypdfium2 | 4.30.0 | Apache-2.0（内置 PDFium 为 BSD-3-Clause） | PDF 文本抽取与栅格化 |
| pypdf | 5.1.0 | BSD-3-Clause | PDF 加密判定与元数据 |
| cryptography | 44.0.0 | Apache-2.0 或 BSD-3-Clause | AES 加密 PDF 解密（pypdf 依赖） |
| python-docx | 1.2.0 | MIT | DOCX 抽取 |
| python-pptx | 1.0.2 | MIT | PPTX 抽取 |
| openpyxl | 3.1.5 | MIT | XLSX 抽取 |
| reportlab | 4.2.5 | BSD-3-Clause | 仅自检样本生成 |
| RapidOCR（rapidocr-onnxruntime） | 1.3.24 | Apache-2.0 | 图片 / 扫描页 OCR |
| ONNX Runtime | ≥1.16 | MIT | OCR 推理 |
| OpenCV（opencv-python-headless） | 随解析环境 | Apache-2.0 | OCR 预处理 |
| PyAV | 随 ASR 环境 | BSD-3-Clause；内置 FFmpeg 以其构建配置为准（通常为 LGPL-2.1） | 音频解码 |
| sherpa-onnx | 随 ASR 环境 | Apache-2.0 | ASR / VAD 推理 |
| Silero VAD | silero_vad.onnx | MIT | 语音分段 |
| Paraformer-zh（FunASR 发布） | int8 权重 | FunASR 代码为 MIT；权重以其模型卡声明为准 | 中文语音转写 |

### 模型权重（需自行下载，不入库）

| 模型 | 许可证 | 说明 |
| --- | --- | --- |
| Qwen3-Embedding-0.6B | Apache-2.0 | 默认嵌入模型 |
| bge-reranker-v2-m3 | Apache-2.0 | Cross-Encoder 重排 |
| jina-colbert-v2 | CC-BY-NC-4.0 ⚠ | 仅非商业实验（STS），默认不启用、不随仓库分发 |
| 其他本地对话模型（如 Bonsai 2.5） | 按发布方许可 | 仅经 OpenAI 兼容端点调用，不随本项目分发 |

### 基础设施容器镜像

| 镜像 | 许可证 | 说明 |
| --- | --- | --- |
| postgres:16-bookworm | PostgreSQL License | 主数据库 |
| 自定义 PG 镜像（pgvector + pg_jieba） | PostgreSQL License；pg_jieba BSD-3-Clause | `infra/pg/Dockerfile` 从源码构建，随镜像分发时保留上游版权与许可文本 |
| redis:7.2-alpine | BSD-3-Clause | 队列与缓存；**固定 7.2**，7.4 起上游改为 RSALv2/SSPL，本项目不使用 |
| caddy:2-alpine | Apache-2.0 | 反向代理 |
| minio/minio:RELEASE.2025-04-22T22-12-26Z | AGPL-3.0 ⚠ | 可选 `--profile s3`；以独立容器运行、未修改；分发镜像或其修改版须履行 AGPL-3.0（提供对应源码），上游源码 https://github.com/minio/minio |

本项目不分发上述容器镜像，仅在 `infra/compose.yml` 中声明；默认对象存储为本地文件系统（`STORAGE_DRIVER=fs`），MinIO 非默认依赖。

### npm 生产依赖中的弱 copyleft 与双许可

| 组件 | 许可证 | 说明 |
| --- | --- | --- |
| occt-import-js 0.0.23（经 `@file-viewer/renderer-3d` → `@file-viewer/geometry-engine` 引入） | LGPL-2.1 ⚠ | 未修改；仅随三维预览的懒加载 chunk 打包，对应 STEP/IGES/BREP 分支，界面与文档未开放这些格式。**对外提供构建产物（dist/静态站点）时须随附 LGPL-2.1 文本与源码获取方式**，并保留用户替换该库的能力。上游：https://www.npmjs.com/package/occt-import-js |
| jszip | MIT 或 GPL-3.0-or-later（双许可） | 本项目按 MIT 使用 |
| dompurify | MPL-2.0 或 Apache-2.0（双许可） | 本项目按 Apache-2.0 使用 |
| duck / lru-cache | BSD / BlueOak-1.0.0 | 宽松许可，无附加义务 |

源码仓库本身只包含依赖声明与锁文件，不包含上述库的编译产物；`apps/web/dist` 等构建目录不入库。

## 附录 A：drawio（Apache-2.0）

diagrams.net 由 JGraph Ltd 及贡献者开发，项目主页 https://www.drawio.com ，源码 https://github.com/jgraph/drawio 。其许可条款与本项目 LICENSE 相同（Apache License 2.0）。

## 附录 B：Mermaid（MIT）

Copyright (c) 2014 - 2022 Knut Sveidqvist

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## 附录 C：KaTeX（MIT + 字体 OFL-1.1）

Copyright (c) 2013-2020 Khan Academy and other contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

`vendor/katex/fonts/` 下的字体按 SIL Open Font License 1.1 授权，全文如下：

```
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## 附录 D：markdown-it（MIT）

Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## 附录 E：three.js（MIT）

Copyright © 2010-2026 three.js authors。完整许可证见 `apps/android/feature/reader/src/main/assets/mesh/LICENSE`。

## 附录 F：Gradle Wrapper（Apache-2.0）

Copyright Gradle Inc.，版本 8.11.1，许可条款与本项目 LICENSE 相同（Apache License 2.0）。
