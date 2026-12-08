#!/usr/bin/env bash
# 第二轮 MinIO 镜像源探测（第一轮：1ms.run not found、daocloud/xuanyuan 403、quay 401、ecr not found）。
# 运行：wsl.exe -d ubuntu-fpga bash -c "bash /mnt/d/Projects/Homework/knowledge-hub/tools/try-minio-images2.sh"
set -u
echo "== local images (all):"
docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | sort | head -30
echo "== 宿主机代理是否可达（docker hub 直连失败时的兜底）:"
timeout 5 bash -c 'echo > /dev/tcp/172.29.64.1/7897' 2>/dev/null && echo "proxy 7897 reachable" || echo "proxy 7897 NOT reachable"
for r in \
  docker.1ms.run/bitnami/minio:latest \
  minio/minio:latest \
  docker.1ms.run/rustfs/rustfs:latest
do
  echo "== $r"
  timeout 240 docker pull "$r" 2>&1 | tail -2
done
