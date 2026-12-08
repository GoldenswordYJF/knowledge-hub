#!/usr/bin/env bash
# 测试镜像源可用性（在 WSL 内执行）
for m in docker.1ms.run docker.xuanyuan.me docker.m.daocloud.io; do
  code=$(curl -s -m 12 -o /dev/null -w '%{http_code}' \
    "https://$m/v2/library/postgres/manifests/16-bookworm" \
    -H 'Accept: application/vnd.docker.distribution.manifest.list.v2+json')
  echo "$m postgres_manifest=$code"
done
echo '--- local postgres images ---'
docker images postgres --format '{{.Repository}}:{{.Tag}} {{.Size}}'
echo '--- direct dockerhub ---'
curl -s -m 12 -o /dev/null -w 'dockerhub=%{http_code}\n' https://registry-1.docker.io/v2/