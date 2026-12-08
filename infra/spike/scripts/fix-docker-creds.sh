#!/usr/bin/env bash
# 移除 WSL docker 客户端残留的 credsStore（Docker Desktop 遗留），备份可回滚。
set -eu
CFG="$HOME/.docker/config.json"
if [ -f "$CFG" ]; then
  cp "$CFG" "$CFG.bak-kh"
  jq 'del(.credsStore, .credHelpers)' "$CFG.bak-kh" > "$CFG"
  echo "fixed; backup at $CFG.bak-kh"
  cat "$CFG"
else
  echo "no config.json"
fi