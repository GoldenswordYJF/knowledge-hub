#!/usr/bin/env bash
# 裸关键词「补一次主题综述」回归探针（口径见 开发记录 R-1134）：
#   手机简洁模式常只输一个关键词（无人机 / 反无人机），门禁全过、资料也进了上下文，
#   但 27B 按提示词第 2 条把"关键词"当"没有具体问题的问句"，回一句「知识库中未找到相关内容」。
#   修法是：仅当"裸关键词 + 检索有资料 + 整段正文就是一句拒答"时，扣住这段不发、按关键词补一次综述。
# 判据三条，缺一即红：
#   1) 有资料的裸关键词必须给出要点与引用卡，且正文里不得再出现"未找到"（证明扣住的拒答没漏给用户）；
#   2) 语料外的裸关键词仍须拒答、零卡片（证明综述不会凭空造证据）；
#   3) 正常问句走原问答路，不受本次改动影响。
# 运行（WSL 内直连 API）：
#   wsl.exe -d ubuntu-fpga -- bash /mnt/d/Models/knowledge-hub/tools/probe-bare-topic-live.sh
#   同上加 --dump 只打印每题指标、不断言
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" && source ./probe-lib.sh
probe_login || exit 1

DUMP=0
[ "${1:-}" = "--dump" ] && DUMP=1
PARSE="$HERE/probe-chat-parse.py"

_chat_once() {
  curl -sN -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
    -d "{\"message\":$(printf '%s' "$1" | _json)}" --max-time 240 "$KH_BASE/ai/chat" |
    python3 "$PARSE"
}

chat_metrics() {
  local out attempt
  # 综述是两次生成，整轮探针更容易撞上登录/问答限流；空响应（model=-）会让"该答"的题假红，
  # 按 60/120 秒退避，最多发三次请求。
  for attempt in 1 2 3; do
    out=$(_chat_once "$1")
    printf '%s' "$out" | grep -q 'model=- ' || break
    [ "$attempt" = 3 ] && break
    printf 'NOTE  %s → 命中限流，等 %s 秒重试\n' "$1" "$((attempt * 60))" >&2
    sleep $((attempt * 60))
  done
  printf '%s\n' "$out"
}

pass=0
fail=0

# expect_digest <问题> <答案须含（正则）> [正文字数下限，缺省 40]：
#   有资料的裸关键词必须综述成答案，且不得漏出拒答句/重试分隔线。
#   字数下限按题给：模型对「图像」这类"语料里只有一处沾边"的关键词会老实说一句短答案（实测 25 字带 [c1]），
#   统一卡 40 字是假红——短而带引用的实话本来就是对的。
expect_digest() {
  local out n
  local minchars="${3:-40}"
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  n=$(printf '%s' "$out" | sed -n 's/^chars=\([0-9]*\).*/\1/p')
  if [ "${n:-0}" -ge "$minchars" ] &&
     printf '%s' "$out" | grep -qE 'cards=[1-9]' &&
     printf '%s' "$out" | grep -q 'degraded=-' &&
     printf '%s' "$out" | grep -q 'noAnswer=0' &&
     printf '%s' "$out" | grep -q 'verified=1' &&
     ! printf '%s' "$out" | sed 's/.*answer=//' | grep -q '未找到' &&
     ! printf '%s' "$out" | sed 's/.*answer=//' | grep -q '引用校验重试' &&
     printf '%s' "$out" | sed 's/.*answer=//' | grep -qE "$2"; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望正文≥%s 字、有卡、无降级、非拒答、正文不含「未找到」/「引用校验重试」且含「%s」）\n        %s\n' \
      "$1" "$minchars" "$2" "$out"; fail=$((fail + 1))
  fi
}

# expect_plain <问题> <答案须含（正则）>：正常问句走原路（一次生成即可，不得被改道）
expect_plain() {
  local out
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  if printf '%s' "$out" | grep -qE 'cards=[1-9]' &&
     printf '%s' "$out" | grep -q 'degraded=-' &&
     printf '%s' "$out" | grep -q 'noAnswer=0' &&
     printf '%s' "$out" | sed 's/.*answer=//' | grep -qE "$2"; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望正常问答：有卡、无降级、答案含「%s」）\n        %s\n' "$1" "$2" "$out"
    fail=$((fail + 1))
  fi
}

# expect_miss <问题>：语料外的裸关键词综述也不得造卡片，且正文只能是那一句固定话术
#   （综述补生成后最容易出的毛病是把"资料中未找到"和"知识库中未找到"连发两遍，这里按整句相等卡死）
expect_miss() {
  local out ans
  out=$(chat_metrics "$1")
  if [ "$DUMP" = 1 ]; then printf 'DUMP  %s → %s\n' "$1" "$out"; return 0; fi
  ans=$(printf '%s' "$out" | sed -n 's/.*answer=//p')
  if [ "$ans" = "知识库中未找到相关内容" ] &&
     printf '%s' "$out" | grep -q 'cards=0 ' &&
     printf '%s' "$out" | grep -q 'degraded=-'; then
    printf 'PASS  %s → %s\n' "$1" "$out"; pass=$((pass + 1))
  else
    printf 'FAIL  %s（期望 cards=0、无降级、正文恰为一句固定话术）\n        %s\n' "$1" "$out"
    fail=$((fail + 1))
  fi
}

# 1) 裸关键词 + 有资料：必须由综述给出要点
expect_digest "无人机" "侦察|打击|监测|作战|型号|FPV|无人机"
expect_digest "反无人机" "探测|监测|干扰|光电|雷达|反无|拦截"
# 1b) 手机实测两题（R-1183）：裸关键词「图像」「ISP」当时只回两句"未找到"（还漏出「—— 引用校验重试 ——」）。
#     根因：27B 把拒答写成带尾句号的整句「资料中未找到与“图像”直接相关的内容。」，
#     旧 isRefusalOnly 的 [^。！？\n]* 跨不过句号 ⇒ 判不出拒答 ⇒ 综述不触发、白跑一次引用校验重试。
expect_digest "图像" "图像|image|jpg|jpeg|png" 20
expect_digest "ISP" "ISP|降噪|白平衡|去马赛克|标定"
# 2) 正常问句：原问答路不变
expect_plain "李群是什么" "流形|群公理|光滑"
# 3) 语料内的"只出现在文件名里"的实体：STS 全量回填（R-1166）后由综述给出答案，
#    Kvertus 是乌克兰反无厂商，语料里有 kvertus-katalog(...).pdf / KVERTUS AD G-6.pdf 两个文件名块，
#    以前（STS 关）只回"未找到"，现在须如实说明"仅提及手册、无具体细节"并给引用卡。
expect_digest "kvertus" "Kvertus|手册"
# 4) 真正语料外的裸关键词：综述也不得造卡片，正文只能是那一句固定话术
#    （fhavengor 在 base/+STS/+knowledge/+both 四种组合下门禁一律拒，bestRerankScore 0.0001–0.0008）
expect_miss "fhavengor"
expect_miss "紫色河马的迁徙路线"
expect_miss "辛迪加量子陀螺仪校准规程"

if [ "$DUMP" = 1 ]; then exit 0; fi
printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
