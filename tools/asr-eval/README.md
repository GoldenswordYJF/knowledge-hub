# ASR 实测（M-1…M-6 已跑）

状态：**检测项按 2026-11-22 20:40 冻结的口径全部跑完（M-1…M-7），就绪探针仍 10/10 PASS**。结论一句话：
**paraformer-zh int8（CPU，8 线程）+ silero VAD 分段**是可用形态——CER 0.047、关键词召回 80.9%、
RTF 0.030（33 倍实时）、活过解析器现有 `RLIMIT_AS=2 GiB`；whisper 慢 3.6 倍还要开口子、GPU 只买到 1.13 倍，两条都不接。
本目录与线上完全隔离：`apps/`、`tools/parser/` 本轮一字未改，权重和 venv 都不进 git。

## 已就绪

**两条候选引擎（都不拉 torch，避免 2 GB 依赖）**

| 引擎 | 包 | 覆盖 | 选它的理由 |
| --- | --- | --- | --- |
| Whisper | `faster-whisper 1.2.1` + `ctranslate2 4.9.1` | 多语、中英混 | 同一个包 `--device cpu/cuda` 换开关就能做 GPU 对照，CPU 侧支持 int8；离线批转写够用 |
| Paraformer-zh | `sherpa-onnx 2.0.3` + `onnxruntime 1.23.2` | 中文（含方言） | 与线上 OCR（RapidOCR/onnxruntime）同源，CPU 行为可直接外推；int8 权重约 230 MB |

对照可选：`funasr 1.4.28`（清华源有，但会拉 torch）——暂不装，等 M-1 判定是否需要。
onnxruntime 侧只装了 CPU 轮子；sherpa 的 CUDA 轮子清华源没有（`sherpa-onnx-cpu/-nvidia` 均无此包名），
GPU 腿目前只有 CT2 这条路可跑，`A-08` 探针已确认 CT2 能枚举到 1 个 CUDA 设备。

**权重**（`models/`，本目录 `.gitignore` 覆盖，重跑 `download-models.sh` 幂等续传）
- `models/whisper/{tiny,base,small}/`（CT2 格式四件套，模型档位阶梯留给 M-2 用）
- `models/paraformer-zh/`（`model.int8.onnx` + `tokens.txt` + `am.mvn` + `config.yaml`）
- `models/vad/silero_vad.onnx`（长音频分段用，M-5 才接；上游 `snakers4/silero-vad` 需授权 401、k2-fsa GitHub 资产 404，取的是公开镜像仓库，来源列表见 `check-vad.sh`）

下载通道实测过（`check-speed.sh`，各取 4 MB）：宿主代理直连 `huggingface.co` **2.31 MB/s** >
`hf-mirror` 1.21 MB/s；WSL 内 `127.0.0.1:7897` 不可达，modelscope 该仓库 resolve 返回错误页。
脚本按"代理优先、失败自动退回 hf-mirror"实现，断点续传交给 `huggingface_hub`。

**样本**（`samples/`，gitignore 覆盖）：8 条真人中文语音，取自 paraformer 仓库 `test_wavs`
——普通话×3、四川话、天津话、河南话、中英混、8k 电话带宽。**内容未经核实**，只用于通路冒烟；
`gt.json` 里 `keywords` 全部留空，精确转写要人工校对后写成 `samples/<同名>.txt`，score.py 才认。

**工装**
```bash
P=.venv-asr/bin/python
$P tools/asr-eval/run-asr.py --engine paraformer --device cpu                 # 中文路
$P tools/asr-eval/run-asr.py --engine whisper --size small --device cpu --compute-type int8
$P tools/asr-eval/run-asr.py --engine whisper --size small --device cuda --compute-type float16 --tag wsp-small-cuda
bash tools/asr-eval/run-m2.sh                                                 # 档位+线程阶梯（7 组）
$P tools/asr-eval/run-m5.py --max-duration 25 --threshold 0.5                # 长音频 VAD 分段
bash tools/asr-eval/run-m5-sens.sh                                           # VAD 参数灵敏度
bash tools/asr-eval/run-m6-ladder.sh                                         # RLIMIT_AS 档位
bash tools/asr-eval/run-m3.sh                                                # GPU 腿 + 显存采样 + 跑后健康检查
$P tools/asr-eval/score.py tools/asr-eval/results/asr-*.json                 # CER + 关键词召回
$P tools/asr-eval/summarize.py                                               # 吞吐/占用一览表
$P tools/asr-eval/robust.py results/asr-para-cpu8.json results/asr-wsp-small-cpu8.json   # 无 GT 时看互一致率
bash tools/probe-asr-env.sh                                                   # 就绪探针（A-01…A-10）
```

## 实测结果（语料 18 条 / 504.1 s，合成 GT 10 条精确转写 + 68 关键词）

**M-1 + M-2 档位与吞吐**（`bash tools/asr-eval/run-m2.sh`，`summarize.py` 汇总、`score.py` 判准）

| 配置 | CER 原文 | CER 简繁归一 | 关键词召回 | RTF | 冷启动 | 峰值 RSS |
| --- | --- | --- | --- | --- | --- | --- |
| paraformer int8 ×8 线程 | **0.0472** | **0.0472** | **80.9% (55/68)** | **0.030** | 1.82 s | 1482 MiB |
| whisper small int8 ×8 | 0.1213 | 0.0452 | 63.2%→76.5% | 0.110 | 2.77 s | 1007 MiB |
| whisper base int8 ×8 | 0.3658 | 0.0861 | 20.6%→60.3% | 0.044 | 1.70 s | 525 MiB |
| whisper tiny int8 ×8 | 0.3879 | 0.1574 | 20.6%→45.6% | 0.026 | 1.22 s | 464 MiB |

- 两个口径都要看：whisper 会随机吐繁体（`機器視覺產品指南`），原文口径 CER/召回双差；但库里全文检索是简体，
  **繁体不是"文体差异"而是检索事故**，所以只报归一后的数字会给 whisper 洗白，简繁列以 `→` 前原文、后归一呈现。
  paraformer 全程简体，两口径一致。
- 线程阶梯（paraformer，准确率与线程数无关，CER/关键词四档完全相同）：1 线程 RTF 0.0985、2 0.0591、4 0.0417、8 0.0303；
  whisper small：2 0.2176、4 0.1458、8 0.110。**paraformer 即使单线程也有 10 倍实时，接入没必要占多线程。**
- 失败点集中在英文技术词：`RGMII`、`pgvector`、`PostgreSQL`、`串阻`——与 OCR 的英文术语同类问题，属词表/后处理，不属引擎。

**M-5 长音频：单次解码 vs VAD 分段**（`run-m5.py`，311.4 s 拼接长录音，14 关键词）

| 喂法 | CER | 关键词 | 耗时 | 说明 |
| --- | --- | --- | --- | --- |
| paraformer 单次 | 0.2934 | 5/14 | 13.0 s | 崩：出现重复/串行文本 |
| paraformer + silero VAD | **0.0169** | **12/14** | 4.31 s | 26 段，只喂 262.8 s 语音 |
| whisper small 单次 | 0.0497 | 10/14 | 32.3 s | 自带 30 s 自切窗，不崩 |

参数灵敏度：最长段 15 s→CER 0.0177、25 s→0.0169、30 s→0.0185；阈值 0.3→0.0160、0.6→0.0185。**对参数不敏感，结论是"必须分段"而不是"调到某档"。**

**M-6 资源护栏**（`bash tools/asr-eval/run-m6-ladder.sh`，每档一个进程，同一 5.6 s 样本）

| 引擎 | 2 GiB（解析器现值） | 4 GiB | 6 GiB | ≥8 GiB | 峰值 RSS |
| --- | --- | --- | --- | --- | --- |
| paraformer int8 | **OK** | OK | OK | OK | 462 MiB |
| whisper small int8 | FAIL `mkl_malloc: failed to allocate memory` | Segmentation fault | OK | OK | 748 MiB |
| whisper tiny int8 | — | OK | — | OK | 262 MiB |

⇒ 选 paraformer 的另一条硬理由：**不用为它把 `parse.py` 的内存硬止抬到 16 GiB**（OCR 当年的坑不重演）。

**M-4 真实录音（无人工 GT，改测引擎互一致率）**（`robust.py asr-para-cpu8 asr-wsp-small-cpu8`）

平均互一致率 89.4%。低于 80% 需人工听：`S_hf_3-sichuan` 60.0%、`S_hf_5-henan` 52.6%（方言，两引擎分歧大=至少一个在掉链子）；
`S_hf_8k` 电话带宽 100%（但只出 13 字，短）；中英混 `S_hf_6` 100%。合成样本 92–100%。
真实语料的人工转写仍缺——库里 14 个对象零音频，需用户提供录音后补 `samples/<同名>.txt`，score.py 立即能出 CER。

**M-3 GPU**（`run-m3.sh`，补上 `libcublas.so.12` 后跑通）

| 配置 | RTF | CER 原文/归一 | 关键词 原文→归一 | 显存 |
| --- | --- | --- | --- | --- |
| whisper small CUDA float16 | 0.0975 | 0.0906 / 0.0499 | 69.1%→75.0% | 峰值 3623 MiB（基线 2470，+1153） |
| whisper small CPU int8 ×8 | 0.1100 | 0.1213 / 0.0452 | 63.2%→76.5% | 峰值 RSS 1007 MiB |
| whisper small CUDA int8_float16 | — | — | — | 18/18 `CUBLAS_STATUS_NOT_SUPPORTED` |

- **GPU 只买到 1.13 倍**：float16 相对 CPU int8 的 RTF 从 0.110 到 0.0975，准确率没提升（繁体输出照旧）。
  原因是 whisper small 太小、beam_size=5 的解码是延迟瓶颈，不是算力瓶颈；5090 也救不回来。
- **GPU 冷启动有个大坑**：CUDA 腿第一条音频 RTF 1.49（5.6 s 音频花 8.39 s），是 cuBLAS 首次调用的启发式/工作区分配；
  后续条才降到 0.0975。也就是说单次转写走 GPU 反而比 CPU 慢 50 倍，只有批量才划算——而批量在 CPU 上已经是 33 倍实时。
- `int8_float16` 在 sm_120（5090）上 cuBLAS 直接 `NOT_SUPPORTED`，这条路对本机不存在。
- WSL 没有系统级 CUDA 运行库，库来自 pip 轮子 `nvidia-cublas-cu12==12.4.2.65`（363 MB，清华源实测只有 0.25–0.29 MB/s，
  下了 24 分 57 秒），`run-m3.sh` 里已把 venv 内路径加进 `LD_LIBRARY_PATH`；不加则 18/18 报 `libcublas.so.12 is not found`（不会静默退回 CPU）。
- **GPU 材料已清理（判定不接之后）**：`nvidia-cublas-cu12` 已从 `.venv-asr` 卸载（回收 537 MB，`requirements.lock.txt` 无 nvidia 行），
  `check-cublas-speed.sh` 已删，`setup-env.sh` 移除装库块，`run-m3.sh` 的 `LD_LIBRARY_PATH` 改为目录存在才导出。
  要复跑 GPU 腿先装回轮子：`.venv-asr/bin/pip install -i $PIP nvidia-cublas-cu12==12.4.2.65`，再跑 `run-m3.sh`。
- **paraformer 的 GPU 开关是假的**（实测，不是推测）：`--device cuda` 不报错、也不涨显存（跑前跑后都是 2470 MiB），
  输出与 CPU 逐字相同、RTF 0.0198 ≈ CPU 的 0.0189——`onnxruntime` 本机只有 CPU 轮子，provider 请求被静默降级。
  要拿到真 GPU 数得换 `onnxruntime-gpu`（再 ~500 MB CUDA 依赖），在 CPU RTF 0.030 的前提下判定不做。
  **教训：GPU 腿必须看显存增量验收，不能只看没报错。**
- 本轮复测时 8080（27B）未运行，显存基线 2470 MiB；8081/8082/4000 跑前跑后全 200，挤显存的前置护栏仍成立（+1.2 GiB 量级）。

**判定**：GPU 不给 ASR 带来任何值得接的收益 ⇒ ASR 走 CPU，显存留给模型服务与嵌入。

## 检测口径（冻结，跑于 2026-11-22 22:00 起）

| 编号 | 测什么 | 判定指标 | 前置 |
| --- | --- | --- | --- |
| M-1 | 中文准确率 | CER + 关键词召回（对齐 OCR 的 91.8%/0.58% 口径） | 需人工校对转写或真实录音语料 |
| M-2 | CPU 吞吐阶梯 | tiny/base/small 与 paraformer 各自的 RTF、冷启动、峰值 RSS | 无 |
| M-3 | GPU 对照 | 同 M-2 + 显存增量；**跑前必须留 8080/8081 余量**（现占 19.5/24.5 GiB） | 需确认是否允许挤显存 |
| M-4 | 鲁棒性 | 8k 电话带宽、方言、中英混各一档掉多少 | M-1 的 GT |
| M-5 | 长音频 | paraformer 单次长度上限（>60 s 现象）、silero VAD 分段前后差异 | 需长录音样本 |
| M-6 | 资源护栏 | 解析子进程 `RLIMIT_AS=2 GiB` 与推理栈是否冲突（OCR 在这里踩过坑，onnxruntime 需 ≥12 GiB 虚拟地址） | 无 |
| M-7 | 接入形态 | 结论出来后按 OCR 同款：缺省关闭开关 + 探针，不改动已有解析分支 | M-1…M-6 |

## 复放（重建环境）
```bash
wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/setup-env.sh
wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/asr-eval/download-models.sh
wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/probe-asr-env.sh
```
包可得性探测：`check-pkgs.sh` / `check-pkgs2.sh`（只查元数据，装前先看）。

## 结论与接入形态（M-7）

- **默认引擎：`sherpa-onnx` paraformer-zh int8，CPU、单线程即可（RTF 0.098 仍是 10 倍实时），必须串 silero VAD 分段。**
- 接入形状照 OCR 那一套：`KH_ASR=0` 缺省关、独立 `.venv-asr`（`KH_ASR_PY` 指路）、解析子进程内跑、`RLIMIT_AS` 保持 2 GiB 不动。
- 长音频按 VAD 段落分块入库（每段自带时间偏移，可支持"找上周那段录音里提到 X 的部分"），单份音频上限先按段数而不是秒数控制。
- **不做**：不接 whisper（内存护栏冲突 + 繁体污染检索）、不接 GPU（M-3 实测 float16 只比 CPU int8 快 1.13 倍，首条还有 1.49 RTF 的冷启动税）、不装 torch 族（`funasr`）。
- **前置缺口**：真实录音语料与人工转写（库里零音频）——接入前至少要有一批真语料复现 M-1，否则 80.9% 只是合成语音的数字。
- 英文技术词（RGMII/pgvector/PostgreSQL）在两个引擎上都丢，属词表/后处理层，与 OCR 的同类问题一起解。

## 线上接线（2026-11-22 23:40，已开启）

M-7 的接入形态已落地，形状与 OCR 相同：
- `tools/start-api.sh` 缺省导出 `KH_ASR=1` / `KH_ASR_PY=.venv-asr/bin/python` / `KH_ASR_MAX_SECONDS=3600`；
  `env.parser.asr` 是唯一闸门，手起 Node 仍缺省关。`upload.util.ts` 据此把音频记 `asr-paraformer`（免描述上传）。
- `parse.py --asr`：PyAV（`av 17.1.0`，自带 FFmpeg）解码 → silero VAD 切段 → paraformer int8 单线程；
  每段一页、正文带 `[mm:ss–mm:ss]` 前缀，`meta.engine="paraformer-zh-int8"`；`RLIMIT_AS` 保持 2 GiB。
- 容量：`KH_ASR_MAX_SECONDS` 超限为终端错误 `ASR_TOO_LONG`；VAD 只送语音段。
- 检索：`PAGE_KINDS` 新增 `audio`（mime `audio/%`），词表 `录音|音频文件|…`；阅读区原生 `<audio>` 播放。
- 探针：离线 `bash tools/probe-asr.sh`（S-01…S-06 **6/6**）、在线 `KH_ASR_EXPECT=on bash tools/probe-asr-live.sh`
  （L-01…L-05 **5/5**，T1 的"物理电路板"可检索、`kind=audio` 命中、预览 `200 audio/wav`）。
- 部署细节与失败码见 `infra/DEPLOYMENT.md` §6.1。

## 已知未做
- 真实录音语料与人工转写（用户决定以后再说）；现有 80.9% 只是合成 TTS 数字。
- 标点/ITN：没测（paraformer 大档自带标点版本可选装）。本轮正文无标点仍可检索，若问答侧觉得可读性差再补。
- 识别结果没有分段级校对 UI，说话人分离不做；已入库的历史音频需 `POST /jobs/:id/retry` 才补转写。
- **GPU 只有 whisper 一条腿有真数**：paraformer 侧的 `--device cuda` 已被证明是静默降级到 CPU（见 M-3），
  真跑要换 `onnxruntime-gpu`；本轮按"CPU RTF 0.030 已无瓶颈"判定不做，不做不等于不能做，补法就是换轮子后复跑 `run-m3.sh`。
- 真实录音的人工转写：`gt.json` 里 `keywords` 仍全空，M-4 因此只给互一致率排序（`robust.py`），不给 CER。
