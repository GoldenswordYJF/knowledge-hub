#!/usr/bin/env bash
# 一键启动 Knowledge Hub 全部服务（WSL ubuntu-fpga 内运行，由仓库根目录 kh-start.cmd 调用）。
# 幂等：已就绪的服务只做健康检查，不重启。
#   Docker : kh-pg / kh-redis（API 不健康时由 restart-and-wait.sh 拉起并等 pg healthy）
#   WSL    : API(:4000) + Worker；健康则跳过重启
#   Windows: 嵌入 8081 CUDA / 8082 NPU、STS 8083、重排 8084（start-embed.ps1 / start-sidecars.ps1）
#   Windows: serve-web(:5173) 反代到「当前」WSL IP:4000（WSL 重启后 IP 会变，见 start-web.ps1）
# 8080 对话模型由 Starter.exe 管理，只检查不启动。
set -uo pipefail
TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
PS1=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
# Windows 宿主在 WSL 里的地址（侧车健康检查用），与 start-api.sh 缺省一致
HOST_IP="${KH_HOST_IP:-$(ip route show default 2>/dev/null | awk '{print $3; exit}')}"
HOST_IP="${HOST_IP:-172.29.64.1}"
WSL_IP="$(hostname -I | awk '{print $1}')"
fail=0

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$1" 2>/dev/null || true; }

api_code="$(http_code http://127.0.0.1:4000/health)"
if [ "$api_code" = "200" ]; then
  echo "[api] already healthy, skip restart"
  if [ -x "$PS1" ]; then
    "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/start-embed.ps1")" 2>&1 | sed 's/^/[embed] /'
    "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/start-sidecars.ps1")" 2>&1 | sed 's/^/[sidecars] /'
  else
    echo "[embed] skip: powershell.exe not found"; fail=1
  fi
else
  echo "[api] not healthy (http=$api_code), starting docker + api + sidecars"
  # 内含 docker start/compose up、start-api.sh（会代拉起 8081-8084）与最长 80s 就绪轮询
  bash "$TOOLS_DIR/restart-and-wait.sh" 2>&1 | sed 's/^/[start] /' || fail=1
fi

web_code="$(http_code "http://$HOST_IP:5173/health")"
if [ "$web_code" = "200" ]; then
  echo "[web] :5173 already healthy"
elif [ -x "$PS1" ]; then
  "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/start-web.ps1")" "$WSL_IP" 2>&1 | sed 's/^/[web] /'
else
  echo "[web] skip: powershell.exe not found"; fail=1
fi

# 等全部就绪；8081 首启权重加载实测 66–135 s，给 160 s。
# 8082（NPU 备用）不作为就绪硬条件，只提示。
echo "[wait] polling readiness (up to 160s)"
req_ok=""
for i in $(seq 1 80); do
  api_code="$(http_code http://127.0.0.1:4000/health)"
  web_code="$(http_code "http://$HOST_IP:5173/health")"
  s8081="$(http_code "http://$HOST_IP:8081/health")"
  s8083="$(http_code "http://$HOST_IP:8083/health")"
  s8084="$(http_code "http://$HOST_IP:8084/health")"
  if [ "$api_code$web_code$s8081$s8083$s8084" = "200200200200200" ]; then req_ok=1; break; fi
  sleep 2
done
s8082="$(http_code "http://$HOST_IP:8082/health")"
chat_code="$(http_code "http://$HOST_IP:8080/v1/models")"
pg_health="$(docker inspect -f '{{.State.Health.Status}}' kh-pg 2>/dev/null || echo absent)"
redis_state="$(docker inspect -f '{{.State.Status}}' kh-redis 2>/dev/null || echo absent)"

echo
echo "== KH status =="
printf '  %-13s %s\n' "pg"          "$pg_health"
printf '  %-13s %s\n' "redis"       "$redis_state"
printf '  %-13s %s\n' "api :4000"   "$api_code"
printf '  %-13s %s\n' "web :5173"   "$web_code  (http://$WSL_IP:5173)"
printf '  %-13s %s\n' "embed :8081" "$s8081  (CUDA)"
printf '  %-13s %s\n' "embed :8082" "$s8082  (NPU/CPU, 备用, 不阻塞就绪)"
printf '  %-13s %s\n' "sts :8083"   "$s8083"
printf '  %-13s %s\n' "rerank:8084" "$s8084"
printf '  %-13s %s\n' "chat :8080"  "$chat_code  (Starter.exe 管理)"

for v in "$api_code" "$web_code" "$s8081" "$s8083" "$s8084"; do
  [ "$v" = "200" ] || fail=1
done
[ "$pg_health" = "healthy" ] || fail=1
[ "$redis_state" = "running" ] || fail=1

if [ "$fail" = "0" ]; then
  echo "ALL KH SERVICES READY"
else
  echo "SOME SERVICES NOT READY (see log above; api log: /tmp/kh-api.log)"
fi
exit "$fail"
