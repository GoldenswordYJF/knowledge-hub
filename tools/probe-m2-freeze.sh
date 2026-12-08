#!/usr/bin/env bash
# M2-A 契约冻结探针：只读核对现网 M2 面路由是否齐备 + /client/config 形状（契约 04 §5.11）。
# 运行（WSL 内直连现网 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-m2-freeze.sh
# 不鉴权：路由存在＝401（守卫拦下），缺失＝404。不写库、不改配置、不重启服务。
set -u
BASE="${KH_BASE:-http://127.0.0.1:4000/api/v1}"
U=01999999-9999-7999-8999-999999999999
pass=0
fail=0

# route <编号> <方法> <路径>
route() {
  local code
  code=$(curl -s -o /dev/null --max-time 10 -w '%{http_code}' -X "$2" "$BASE$3")
  if [ "$code" = 401 ]; then
    printf 'PASS  %s  %s %s -> 401\n' "$1" "$2" "$3"; pass=$((pass + 1))
  else
    printf 'FAIL  %s  %s %s -> %s（期望 401；404=路由缺失）\n' "$1" "$2" "$3" "$code"; fail=$((fail + 1))
  fi
}

route FZ-01 GET    "/spaces/$U/pages"
route FZ-02 GET    "/ai/sessions"
route FZ-03 GET    "/notifications"
route FZ-04 GET    "/jobs"
route FZ-05 POST   "/uploads/init"
route FZ-06 POST   "/uploads/$U/parts/1/sign"
route FZ-07 GET    "/uploads/$U"
route FZ-08 DELETE "/uploads/$U"
route FZ-09 POST   "/uploads/$U/complete"
route FZ-10 POST   "/sync/bootstrap"
route FZ-11 GET    "/sync/changes"
route FZ-12 POST   "/notifications/push/devices"
route FZ-13 DELETE "/notifications/push/devices/probe-device"
route FZ-14 POST   "/ai/chat"
route FZ-15 POST   "/ai/page-ask"
route FZ-16 DELETE "/ai/streams/$U"
route FZ-17 GET    "/pages/$U/objects/$U/download"

cfg=$(curl -s --max-time 10 "$BASE/client/config")

# has <编号> <字面量>
has() {
  if printf '%s' "$cfg" | grep -qF "$2"; then
    printf 'PASS  %s  config 含 %s\n' "$1" "$2"; pass=$((pass + 1))
  else
    printf 'FAIL  %s  config 缺 %s\n%s\n' "$1" "$2" "$cfg"; fail=$((fail + 1))
  fi
}

has FZ-18 '"apiVersion":"v1"'
has FZ-19 '"minAppVersion"'
has FZ-20 '"maxBytes":104857600'
has FZ-21 '"partSize":8388608'
has FZ-22 '"sessionHours":24'
has FZ-23 '"offlineCache":true'
has FZ-24 '"rangeDownload":true'
has FZ-25 '"sseResume":true'
has FZ-26 '"resumableUpload":'
has FZ-27 '"push":'

# 配置面不得下发任何密钥/令牌字段
if printf '%s' "$cfg" | grep -qiE 'secret|password|token|apikey'; then
  printf 'FAIL  FZ-28  config 含疑似密钥字段\n%s\n' "$cfg"; fail=$((fail + 1))
else
  printf 'PASS  FZ-28  config 无密钥字段\n'; pass=$((pass + 1))
fi

printf '\nCONFIG %s\n' "$cfg"
printf 'NOTE  resumableUpload 随 STORAGE_DRIVER 变（fs=false / minio=true）；deepLinkHost 为空＝KH_DEEP_LINK_HOST 未配置，安卓 App Links 前须补。\n'
printf 'PASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]