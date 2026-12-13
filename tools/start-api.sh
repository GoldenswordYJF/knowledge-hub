#!/usr/bin/env bash
# 启动 API 与 Worker（WSL 内运行）。已在跑则先退出，避免端口冲突。
# 同时通过 Windows interop 拉起宿主机嵌入服务（8081 CUDA 主路 / 8082 NPU 备用）
# 与检索侧车（8083 STS/ColBERT / 8084 Cross-Encoder 重排）。
set -uo pipefail
TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$TOOLS_DIR/../apps/api"
export DATABASE_URL="${DATABASE_URL:-postgresql://kh:kh_dev_pw_2026@localhost:5432/kh}"
export PORT="${PORT:-4000}"
# 线上默认开启 OCR 与 ASR（要关就显式 KH_OCR=0 / KH_ASR=0 启动）；解释器缺省用仓库内独立 venv。
REPO_DIR="$(cd "$TOOLS_DIR/.." && pwd)"
export KH_OCR="${KH_OCR:-1}"
export KH_OCR_PY="${KH_OCR_PY:-$REPO_DIR/.venv-ocr/bin/python}"
export KH_OCR_MAX_PAGES="${KH_OCR_MAX_PAGES:-50}"
export KH_ASR="${KH_ASR:-1}"
export KH_ASR_PY="${KH_ASR_PY:-$REPO_DIR/.venv-asr/bin/python}"
export KH_ASR_MAX_SECONDS="${KH_ASR_MAX_SECONDS:-3600}"
# 检索增强四路全开（2026-11-30 实测后定档，见 开发记录 R-1166+）：
#   STS_ENABLED=1        → 第四路 ColBERT MaxSim（8083；索引侧 indexing.service 同旗标回填 sts_tokens）
#   KH_KNOWLEDGE_RECALL=1 → 知识节点召回路（5096 节点全有嵌入、1 条活跃发布）
# 都可用显式 0 关闭回退到"只有 dense+BM25+rerank"的原行为；侧车不可用时两条路都静默降级，不阻塞问答。
export STS_ENABLED="${STS_ENABLED:-1}"
export KH_KNOWLEDGE_RECALL="${KH_KNOWLEDGE_RECALL:-1}"
# 聊天模型 id 跟随 8080 实际加载的档案：切档（27B / IQ3_S / NVFP4）不必回来改这里，
# 否则 env.ts 的缺省 bonsai2-27b 会让所有问答 400。8080 未起或不可达时退回缺省。
export KH_HOST_IP="${KH_HOST_IP:-172.29.64.1}"
_chat_id=$(curl -s --max-time 3 "http://$KH_HOST_IP:8080/v1/models" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data[0].id)}catch(e){}})')
export CHAT_MODEL="${CHAT_MODEL:-${_chat_id:-bonsai2-27b}}"
echo "chat model: $CHAT_MODEL"
for pat in "node dist/main.js" "node dist/worker-main.js"; do
  pids=$(pgrep -f "$pat" || true)
  [ -n "$pids" ] && kill $pids && echo "stopped: $pat ($pids)"
done
sleep 1
setsid nohup node dist/main.js > /tmp/kh-api.log 2>&1 < /dev/null &
setsid nohup node dist/worker-main.js > /tmp/kh-worker.log 2>&1 < /dev/null &
PS1=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
if [ -x "$PS1" ]; then
  "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/start-embed.ps1")" > /tmp/kh-embed-start.log 2>&1 \
    && sed 's/^/[embed] /' /tmp/kh-embed-start.log \
    || echo "[embed] 启动脚本失败，见 /tmp/kh-embed-start.log"
else
  echo "[embed] 跳过：WSL 内找不到 powershell.exe（手工启动 8081/8082）"
fi
if [ -x "$PS1" ]; then
  "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/start-sidecars.ps1")" > /tmp/kh-sidecars-start.log 2>&1 \
    && sed 's/^/[sidecars] /' /tmp/kh-sidecars-start.log \
    || echo "[sidecars] 启动脚本失败，见 /tmp/kh-sidecars-start.log"
else
  echo "[sidecars] 跳过：WSL 内找不到 powershell.exe（手工启动 8083/8084）"
fi
for i in $(seq 1 100); do
  sleep 1
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/health" || true)
  [ "$code" = "200" ] && { echo "api ready ($((i))s) pid=$(pgrep -f 'node dist/main.js' | tr '\n' ' ') worker=$(pgrep -f 'node dist/worker-main.js' | tr '\n' ' ')"; exit 0; }
done
echo "api not ready"; tail -5 /tmp/kh-api.log; exit 1