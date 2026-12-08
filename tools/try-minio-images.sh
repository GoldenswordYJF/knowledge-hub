#!/usr/bin/env bash
# 探测哪个镜像源能拉到 MinIO（1ms.run 上 minio/minio:latest 返回 not found）。
# 运行：wsl.exe -d ubuntu-fpga bash /mnt/d/Projects/Homework/knowledge-hub/tools/try-minio-images.sh
set -u
for r in \
  m.daocloud.io/docker.io/minio/minio:latest \
  docker.xuanyuan.me/minio/minio:latest \
  docker.1ms.run/minio/minio:RELEASE.2025-04-22T22-12-26Z \
  quay.io/minio/minio:latest \
  public.ecr.aws/minio/minio:latest
do
  echo "== $r"
  timeout 240 docker pull "$r" 2>&1 | tail -2
done
echo "== local images matching minio:"
docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | grep -i minio || echo "(none)"
