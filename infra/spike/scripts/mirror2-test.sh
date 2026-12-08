#!/usr/bin/env bash
for u in \
  https://mirrors.aliyun.com/debian/dists/bookworm/Release \
  https://mirrors.tuna.tsinghua.edu.cn/debian/dists/bookworm/Release \
  https://mirrors.ustc.edu.cn/debian/dists/bookworm/Release \
  https://apt.postgresql.org/pub/repos/apt/dists/bookworm-pgdg/Release \
  https://github.com/pgvector/pgvector ; do
  code=$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$u")
  echo "$code  $u"
done