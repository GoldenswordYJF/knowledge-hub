#!/usr/bin/env bash
# Spike A 构建：显式拉取基础镜像到本地（避开坏镜像源），再构建。
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
LOG="$ROOT/.build.log"
SPIKE="$ROOT/infra/spike"
BASE=postgres:16-bookworm

echo "== pull base image ==" > "$LOG"
pulled=""
for reg in docker.1ms.run docker.m.daocloud.io; do
  echo "trying $reg/library/$BASE" >> "$LOG"
  if docker pull "$reg/library/$BASE" >> "$LOG" 2>&1; then
    docker tag "$reg/library/$BASE" "$BASE" >> "$LOG" 2>&1
    pulled="$reg"
    break
  fi
done
if [ -z "$pulled" ]; then
  echo "BASE_PULL_FAILED" >> "$LOG"
  exit 1
fi
echo "pulled_from=$pulled" >> "$LOG"
docker images "$BASE" --format '{{.Repository}}:{{.Tag}} {{.Size}}' >> "$LOG" 2>&1

echo "== build spike pg ==" >> "$LOG"
cd "$SPIKE" || exit 1
docker compose -p kh-spike build pg >> "$LOG" 2>&1
echo "BUILD_EXIT=$?" >> "$LOG"
docker images kh-spike/pg16-vector-jieba --format '{{.Repository}}:{{.Tag}} {{.Size}}' >> "$LOG" 2>&1