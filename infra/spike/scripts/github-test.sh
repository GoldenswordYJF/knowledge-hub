#!/usr/bin/env bash
echo "== github direct =="
curl -s -m 15 -o /dev/null -w 'direct=%{http_code}\n' https://github.com/pgvector/pgvector
echo "== github via host proxy =="
curl -s -m 15 -x http://172.29.64.1:7897 -o /dev/null -w 'proxy=%{http_code}\n' https://github.com/pgvector/pgvector
echo "== codeload via proxy (tarball) =="
curl -s -m 20 -x http://172.29.64.1:7897 -o /dev/null -w 'codeload=%{http_code}\n' -L https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.8.0