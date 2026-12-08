# OCR 可行性实测（任务 #46，2026-11-22）

线上解析器（`tools/parser/parse.py`）**未被改动**：图片仍走 `description-only`，无文本层的 PDF 页仍只给 `OCR_NEEDED`。
本目录只做离线测量，用来回答"图片/扫描件正文能不能入库、代价多大、怎么接"。

## 结论

**可行，但只作为可选增强（缺省关闭），并且必须先缩放再识别。**

| 判定项 | 实测 | 判定 |
| --- | --- | --- |
| 中文正文可用性（关键词命中＝将来能不能被搜到） | 45/49 = **91.8%** | 达标 |
| 字准率（合成样本，GT 为渲染原文） | CER **0.58%** | 达标 |
| 无文字照片幻觉 | 5000 万像素湖景照输出 **0 行 0 字** | 安全 |
| 单页耗时（24 核 WSL，CPU） | 清晰页 1.3–1.5 s，密排页 2.7–3.0 s | 可接受（异步 worker） |
| 峰值内存 | 缩放后 **584–717 MB** | 必须独占一个 worker |
| 整册成本（真实书） | 1863 页里 **0 页**无文本层；47 页册 **3 页**需 OCR ≈ 7.5 s | "文本层优先"能省掉绝大多数页 |
| 若不先看文本层、全册硬扫 | 4.3 s/页 → 1863 页 ≈ **134 分钟** | 禁止 |
| 对照引擎 tesseract 4.1.1 | 命中 53.1%、CER 2.6%、RSS ~100 MB | 中文正文**不可用**，只做兜底 |

失效模式（都是真实样本上量出来的）：

1. **形近字**：翻拍低分辨率下 `数字孪生` 全部误识为 `数字李生`（B 样本唯一漏词）。句子其余完整，精确短语检索会漏。
2. **小字英文标识符漏识**：密排目录树截图（C）漏 `recipes-kernel`/`components`/`顶层驱动` 3 个。
3. **缩放代价陡峭**：最长边 2000→1200 时，C 样本命中 **7/10 → 0/10**、均置信 0.951→0.755。所以**下限 2000**；2500 不涨命中（29/33 不变）只涨耗时与内存（819 MB），**上限取 2000**。
4. **不解码就送的代价**：50 MP 原图整幅直送识别单页 **18.4 s**（缩放后 1.5 s）；整幅解码 RSS 416 MB，JPEG `draft` 预缩放解码仅 **59 MB**。故解码阶段就用 `draft`/`dpi` 限幅。
5. **密排框线图行序错乱**：193 行按 y 排序仍有交叉，影响阅读不影响关键词命中。

## 样本集（7 张 + 2 本真实 PDF）

| 文件 | 来源 | 形态 |
| --- | --- | --- |
| `E_doc_28.png` / `E_small_16.png` | `make-synthetic.py` 用微软雅黑渲染，GT 见 `samples/E_gt.txt` | 文档级 28 px / 截图级 16 px |
| `A_photo.jpg` | 库内对象 8.8 MB，8160×6120 | 无文字照片（幻觉检查） |
| `B_small.png` | 库内对象 2.2 MB，1280×1467 | 翻拍 PPT（北斗监测评估任务书），带斜向水印 |
| `C_screenshot.png` | 库内对象 239 KB，1018×1977 | 工程目录树截图，小字中英混排 |
| `D_scan_p1.png` / `D_scan_p4.png` | 真实 PDF 第 1/4 页（`get_text()` 分别 0 与 8 字符），200 dpi 栅格 | 扫描页：封面大字 / 多栏时间线小字 |
| 两本真实 PDF | `objects/source/7efd…pdf`（47 页，3 页无文本层）、`60c8…pdf`（1863 页，0 页无文本层） | 整册成本 |

`samples/` 已 `.gitignore`（用户文档副本 + 16 MB 二进制不入 git）；重建命令见下。

## 复放

```bash
# 一次性环境（.venv-ocr 与线上 .venv-parser 隔离；tesseract 走 apt）
wsl.exe -d ubuntu-fpga bash -c "bash /mnt/d/Models/knowledge-hub/tools/ocr-eval/setup-env.sh"

# 样本重建（真实样本从对象库复制；扫描页按 dpi 栅格）
wsl.exe -d ubuntu-fpga bash -c "cd /mnt/d/Models/knowledge-hub && .venv-ocr/bin/python tools/ocr-eval/make-synthetic.py"

# 引擎 × 样本 + 判定
wsl.exe -d ubuntu-fpga bash -c "cd /mnt/d/Models/knowledge-hub && \
  .venv-ocr/bin/python tools/ocr-eval/run-ocr.py --engine both --max-side 2000 --tag v1 && \
  .venv-ocr/bin/python tools/ocr-eval/score.py tools/ocr-eval/results/ocr-maxside2000-v1.json"

# 缩放敏感性（1200 / 2500 各跑一次，与 2000 对照）
wsl.exe -d ubuntu-fpga bash -c "cd /mnt/d/Models/knowledge-hub && \
  .venv-ocr/bin/python tools/ocr-eval/run-ocr.py --engine rapid --max-side 1200 --tag v1"

# 解码策略内存（每模式独立进程，否则 ru_maxrss 只增不减）
wsl.exe -d ubuntu-fpga bash -c "bash /mnt/d/Models/knowledge-hub/tools/ocr-eval/run-rss-probe.sh"

# 整册成本（真实 PDF）
wsl.exe -d ubuntu-fpga bash -c "cd /mnt/d/Models/knowledge-hub && \
  .venv-ocr/bin/python tools/ocr-eval/run-pdf.py apps/api/var/objects/source/7e/fd/7efdf2e9c64ce04eb793a07e83efe7ea6513857da2d526fcec137166763b1d1f.pdf --pages 12"
```

## 接入方案（2026-11-22 19:30 已按此实施，测试点 R-75…R-85；偏差见末尾）

1. **依赖隔离**：OCR 只装 `.venv-ocr`（已就绪），线上 `.venv-parser` 不动；新增 env `KH_OCR`（缺省 `0`）与 `KH_OCR_PY`。缺省关闭 ⇒ 现网行为与今天逐字节一致。
2. **`parse.py` 增 `--ocr`**：新增 `parse_image()`（png/jpg/jpeg/webp/tif）产出单页文本；PDF 仅对 `len(get_text())<20` 的页调 OCR，其余保持文本层；`OCR_NEEDED` 语义保留（OCR 不可用时照旧告警）。
3. **`parser.service.ts`**：`formatOf` 增 image MIME→format 映射（现在对图片 MIME 返回 `""`，见 [parser.service.ts:62-70](apps/api/src/parser/parser.service.ts#L62-L70)）；OCR 作业单独超时（建议 90 s/页、整册上限沿用 `env.parser.timeoutMs`）。
4. **预处理硬约束**：解码即限幅（JPEG `draft`／PDF `dpi≈200`），送识别最长边 2000、只降不升；OCR worker 并发 1、独占 ~700 MB。
5. **上传侧**：图片描述改为可选（现在强制，见 [upload.service.ts:59](apps/api/src/uploads/upload.service.ts#L59)），`page.parser` 记 `ocr-rapidocr`；OCR 失败回落 `description-only` 并记 `OCR_FAILED`。
6. **检索/问答链路零改动**：OCR 文本进现有分块→嵌入→`index_version` 原子切换；`kind=image` 过滤仍按 MIME。
7. **待补的对照**：8080 的 bonsai2-27b（带 vision）做同集 A/B 未测——该服务现关且属在线服务，不宜作为离线批处理缺省；若要接，用同一 `gt.json` 与 `score.py` 判定。

### 实施时的两点偏差

- **第 3 步的"OCR 作业单独超时"没有做**：`KH_PARSE_TIMEOUT_MS=600 s` 够用（实测 3 页 7.5 s），
  真正的风险是整册扫描件无人值守地扫下去，改为限页数 `KH_OCR_MAX_PAGES=50`（超出记 `OCR_LIMITED`）。
- **必须放宽 `parse.py` 的 `RLIMIT_AS`**：解析器原有 2 GiB 地址空间硬止与 onnxruntime 不共存。
  档位实测（`run-rlimit-ladder.sh`、`rlimit-probe.py`）：2/4 GiB 挂死 300 s 无输出、6 GiB
  `MemoryError: Unable to allocate 34.1 MiB … (1504, 1984, 3)`、8 GiB `ONNXRuntimeError`、
  12 GiB 起正常；峰值 RSS 只有 650–780 MB，即失败的是虚拟地址预留而不是实际占用。
  故 `--ocr` 时上限取 16 GiB，不开 OCR 仍是 2 GiB（压缩炸弹防护不变）。
