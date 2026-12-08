#!/usr/bin/env bash
# 停止 Knowledge Hub 全部服务（幂等，可重复执行）。
#   WSL:     API(:4000) 与 Worker
#   Windows: serve-web(:5173)、嵌入(:8081/:8082)、STS(:8083)、重排(:8084)
#   Docker:  kh 项目的容器（pg / redis / 可选 minio），compose down 不带 -v，数据卷保留
# 只操作 kh 项目，不影响同引擎里其他项目的容器。
# 8080 对话模型由 Starter.exe 管理，本脚本不停，仅在仍监听时提示。
# 用法（WSL ubuntu-fpga 内）：bash tools/stop-all.sh
set -uo pipefail

TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$TOOLS_DIR/.." && pwd)"
PS1=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
fail=0

echo "[api] stop API and Worker"
for pat in "node dist/main.js" "node dist/worker-main.js"; do
  pids=$(pgrep -f "$pat" || true)
  if [ -n "$pids" ]; then
    kill $pids 2>/dev/null && echo "  stopped: $pat ($pids)"
  fi
done
for _ in 1 2 3 4 5; do
  pgrep -f "node dist/(main|worker-main)\.js" >/dev/null || break
  sleep 1
done
left=$(pgrep -f "node dist/(main|worker-main)\.js" || true)
if [ -n "$left" ]; then
  kill -9 $left 2>/dev/null && echo "  killed -9: $left"
fi

echo "[host] stop serve-web / embed / sts / rerank"
if [ -x "$PS1" ]; then
  "$PS1" -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w "$TOOLS_DIR/stop-all.ps1")" || fail=1
else
  echo "  skip: powershell.exe not found"; fail=1
fi

echo "[docker] down project kh (volumes kept)"
if command -v docker >/dev/null 2>&1; then
  ( cd "$REPO_DIR/infra" && docker compose -p kh down --timeout 15 ) || fail=1
  # 手工 docker run 启动的 kh-* 容器不在 compose 项目里，按名字前缀补停（只停不删）
  rest=$(docker ps --format '{{.Names}}' | grep -E '^kh-' || true)
  if [ -n "$rest" ]; then
    docker stop $rest >/dev/null && echo "  stopped non-compose: $(echo $rest)"
  fi
else
  echo "  skip: docker not found"; fail=1
fi

echo "[verify]"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4000/health || true)
if [ "$code" = "200" ]; then
  echo "  FAIL api still answering :4000"; fail=1
else
  echo "  ok api :4000 closed"
fi

if [ -x "$PS1" ]; then
  for p in 5173 8081 8082 8083 8084; do
    if "$PS1" -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue) { exit 1 }" >/dev/null 2>&1; then
      echo "  ok :$p closed"
    else
      echo "  FAIL :$p still listening"; fail=1
    fi
  done
fi

kh=$(docker ps --filter "name=kh-" --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')
if [ -n "${kh// /}" ]; then
  echo "  FAIL kh containers: $kh"; fail=1
else
  echo "  ok kh containers stopped"
fi

if [ "$fail" = "0" ]; then
  echo "all KH services stopped"
else
  echo "some steps failed"
fi
exit "$fail"
