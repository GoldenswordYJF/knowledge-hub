#!/usr/bin/env bash
# 重启 API/worker 并轮询 /health 就绪（start-api.sh 自身只等 20s 就返回）。
# 先确保 pg/redis 容器在跑：stop-all.sh 之后直接重启不会撞 Prisma P1001。
# 用法：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/restart-and-wait.sh
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
docker start kh-redis >/dev/null 2>&1 || true
docker ps --format '{{.Names}}' | grep -qx kh-redis \
  || ( cd "$REPO_DIR/infra" && docker compose -p kh up -d redis ) >/dev/null 2>&1
docker ps --format '{{.Names}}' | grep -qx kh-pg \
  || ( cd "$REPO_DIR/infra" && docker compose -p kh up -d pg ) >/dev/null 2>&1
for i in $(seq 1 40); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' kh-pg 2>/dev/null)" = healthy ] && break
  sleep 2
done
bash "$REPO_DIR/tools/start-api.sh" 2>&1 | sed 's/^/[start] /'
for i in $(seq 1 30); do
  sleep 2
  c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4000/health)
  if [ "$c" = "200" ]; then
    echo "ready attempt=$i pid=$(pgrep -f 'node dist/main.js' | tr '\n' ' ')"
    exit 0
  fi
done
echo NOT_READY
tail -6 /tmp/kh-api.log
