#!/usr/bin/env bash
# 实测 aliyun 单个 .deb 下载吞吐（取一个中等大小包）
url="http://mirrors.aliyun.com/debian/pool/main/g/gcc-12/cpp-12_12.2.0-14+deb12u1_amd64.deb"
echo "== aliyun cpp-12 (~9.7MB) =="
curl -s -m 40 -o /dev/null -w 'code=%{http_code} size=%{size_download}B time=%{time_total}s speed=%{speed_download}B/s\n' "$url"
echo "== tuna 同包对比 =="
curl -s -m 40 -o /dev/null -w 'code=%{http_code} size=%{size_download}B time=%{time_total}s speed=%{speed_download}B/s\n' \
  "https://mirrors.tuna.tsinghua.edu.cn/debian/pool/main/g/gcc-12/cpp-12_12.2.0-14+deb12u1_amd64.deb"