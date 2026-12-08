#!/usr/bin/env bash
# 降级检索回归探针：模型服务（8080）不可用时，问答必须退化成"可展示的检索清单"。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-degraded.sh
# 前置：kh 库已灌入回归语料（见 开发记录.md 测试点 R-01…R-12）。
set -u
cd "$(dirname "$0")" && source ./probe-lib.sh
probe_login || exit 1

# 语料前提：探针夹具被回收站清除后，缺失项应 SKIP 而不是记成产品回归。
missing=$(docker exec kh-pg psql -q -U kh -d kh -tAc "
  SELECT label FROM (VALUES
    ('中等负载.CSV'), ('水库大坝安全监测'), ('机器视觉指南'),
    ('客户访谈纪要'), ('DP83867')
  ) AS need(label)
  WHERE NOT EXISTS (
    SELECT 1 FROM pages p
    WHERE p.deleted_at IS NULL AND p.title ILIKE '%' || need.label || '%'
  );" 2>/dev/null | tr -d '\r' | paste -sd '、' -)
if [ -n "$missing" ]; then
  echo "SKIP: 语料前提缺失（$missing），请先恢复对应活页再跑"
  exit 0
fi

# 前提门禁：本探针断言的是「模型不可达 → 退化成检索清单」的形态（首卡=检索名次）。
# 8080 在线时 CARDS 变成答案引用集，首卡顺序不再等于检索结果，FAIL 是探针前提错了，不是 KH 坏了
# ——留痕见开发记录 R-215。要跑它先把 chat provider 指死端口，跑完改回来。
if probe_chat "中等负载" | grep -q '^   A:'; then
  echo "ABORT: 模型服务在线（拿到生成答案），本探针需先把 chat provider base_url 指到死端口再跑"
  exit 2
fi

pass=0
fail=0

# expect_hit <问题> <首张卡片标题片段>
expect_hit() {
  local out
  out=$(probe_chat "$1" 2>&1)
  if printf '%s' "$out" | grep -q "CARDS: \[.*$2"; then
    printf 'PASS  %s → %s\n' "$1" "$2"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望首卡含 %s）\n%s\n' "$1" "$2" "$out"; fail=$((fail + 1))
  fi
}

# expect_miss <问题>
expect_miss() {
  local out
  out=$(probe_chat "$1" 2>&1)
  if printf '%s' "$out" | grep -q "CARDS: \[\]"; then
    printf 'PASS  %s → 空清单\n' "$1"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望空清单）\n%s\n' "$1" "$out"; fail=$((fail + 1))
  fi
}

# 语料里没有内容的问题：不得摆出任何卡片
expect_miss "辛迪加量子陀螺仪校准规程"
expect_miss "紫色河马的迁徙路线"
expect_miss "2027年火星殖民预算"

# 文件名片段 / 自然语言找文件：按名命中排第一
expect_hit "中等负载" "中等负载.CSV"
expect_hit "负载.CS" "中等负载.CSV"
expect_hit "帮我找一下文件名里带 中等负载 的那个文件" "中等负载.CSV"
expect_hit "2026年有哪些中等负载的测试记录" "中等负载.CSV"

# 正文类问题：命中真实文档，不误判为未找到
expect_hit "水库大坝的监测数据怎么看" "水库大坝安全监测"
expect_hit "机器视觉指南里提到了哪些产品" "机器视觉指南"
expect_hit "客户访谈纪要里的报价是多少" "客户访谈纪要"
expect_hit "Zynq7000 的 GP 口怎么接 DP83867" "DP83867"

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
