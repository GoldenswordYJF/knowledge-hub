#!/usr/bin/env bash
# 第三轮：MinIO 镜像源。已确认 dl.min.io 公开二进制返回 410 Gone，
# 前两轮失败原因：1ms.run/bitnami 均 not found，xuanyuan 与 m.daocloud.io 返回 403，quay 401，ECR not found。
# 运行：wsl.exe -d ubuntu-fpga bash -c "bash /mnt/d/Projects/Homework/knowledge-hub/tools/try-minio-images3.sh"
set -u
for r in \
  docker.m.daocloud.io/minio/minio:latest \
  hub.rat.dev/minio/minio:latest \
  docker.aityp.com/minio/minio:latest \
  docker.xuanyuan.me/library/minio:latest
do
  echo "== $r"
  timeout 180 docker pull "$r" 2>&1 | tail -1
done
echo "== rustfs（GitHub Releases，走宿主机代理）:"
timeout 40 curl -sx 172.29.64.1:7897 -s https://api.github.com/repos/rustfs/rustfs/releases/latest 2>/dev/null \
  | grep -oE '"(tag_name|name)": *"[^"]*"' | head -20
echo "== local s3-capable images:"
docker images --format '{{.Repository}}:{{.Tag}}' | grep -iE 'minio|rustfs|seaweed|garage|ceph' || echo "(none)"
