#!/usr/bin/env bash
# F-10 网页剪藏/指定链接抓取端到端探针。
# 前置：API+Worker 已按 dist 构建（tools/start-api.sh 会重启），本脚本自己把线上
#      栈以 KH_CRAWL_ALLOW_PRIVATE=1 重启一次以便抓本机夹具，结束时再以缺省配置重启。
# 夹具自己起在本机 18088，自己删页、自己恢复白名单，不动既有语料。
# 运行：wsl.exe -d ubuntu-fpga -- bash /mnt/d/Projects/Homework/knowledge-hub/tools/probe-crawl.sh
set -u
cd "$(dirname "$0")" || exit 1
source ./probe-lib.sh
REPO=$(cd .. && pwd)
TMP=$(mktemp -d)
FIXPORT=18088
FIXPID=""
CREATED=""
ORIG_WHITELIST=""
RESTARTED_ONCE=0
pass=0
fail=0
ok() { printf 'PASS  %s\n' "$1"; pass=$((pass + 1)); }
no() { printf 'FAIL  %s\n      %s\n' "$1" "$2"; fail=$((fail + 1)); }

wait_health() { # start-api.sh 只等 20s；全新 dist 在 9p 上冷启动会更慢
  local i
  for i in $(seq 1 40); do
    if curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4000/health 2>/dev/null | grep -q 200; then
      return 0
    fi
    sleep 2
  done
  return 1
}

restart_stack() { # $1=1 允许私网
  if [ "$1" = "1" ]; then
    KH_CRAWL_ALLOW_PRIVATE=1 bash "$REPO/tools/start-api.sh" >/tmp/kh-crawl-start.log 2>&1
  else
    bash "$REPO/tools/start-api.sh" >/tmp/kh-crawl-start.log 2>&1
  fi
  wait_health
}

cleanup() {
  local p
  for p in $CREATED; do
    curl -s -o /dev/null -b "$KH_JAR" -H "x-csrf-token: $KH_CSRF" -X DELETE "$KH_BASE/pages/$p"
  done
  [ -n "$FIXPID" ] && kill "$FIXPID" 2>/dev/null
  if [ "$RESTARTED_ONCE" = "1" ]; then
    # 无论探针走到哪一步，都不把「允许私网」留在线上。
    if restart_stack 0; then
      RESTARTED_ONCE=0
    fi
  fi
  if [ -n "$ORIG_WHITELIST" ]; then
    curl -s -o /dev/null -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
      -X PATCH -d "{\"crawl\":{\"whitelist\":$ORIG_WHITELIST}}" "$KH_BASE/admin/settings"
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

sql() {
  docker exec -i kh-pg psql -U kh -d kh -E -A -F'|' -v ON_ERROR_STOP=1 <<SQL
$1
SQL
}
post() { # path json → "http_code<TAB>body"
  printf '%s' "$(curl -s -m 60 -w $'\n%{http_code}' -b "$KH_JAR" -H 'content-type: application/json' \
    -H "x-csrf-token: $KH_CSRF" -d "$2" "$KH_BASE$1" | python3 -c 'import sys;s=sys.stdin.read();b,c=s.rsplit("\n",1);print(c+"\t"+b)')"
}
patch() { # path json → "http_code<TAB>body"
  printf '%s' "$(curl -s -m 60 -w $'\n%{http_code}' -b "$KH_JAR" -H 'content-type: application/json' \
    -H "x-csrf-token: $KH_CSRF" -X PATCH -d "$2" "$KH_BASE$1" | python3 -c 'import sys;s=sys.stdin.read();b,c=s.rsplit("\n",1);print(c+"\t"+b)')"
}
jget() { # json path-expr python → str
  printf '%s' "$1" | python3 -c "import json,sys
d=json.load(sys.stdin)
try: print($2)
except Exception: print('')" 2>/dev/null
}
wait_job() { # jobId [轮数] → "status<TAB>error_code<TAB>error_message"
  local id=$1 n=${2:-40} i j st
  for i in $(seq 1 "$n"); do
    sleep 3
    j=$(curl -s -b "$KH_JAR" "$KH_BASE/jobs/$id")
    st=$(printf '%s' "$j" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["status"],d.get("errorCode") or "",(d.get("errorMessage") or "").replace("\t"," "),sep="\t")' 2>/dev/null)
    case "$st" in
      ready* | failed* | cancelled*) printf '%s' "$st"; return 0 ;;
    esac
  done
  printf 'timeout\t\t'; return 1
}
page_field() { # pageId python-expr-on-d
  curl -s -b "$KH_JAR" "$KH_BASE/pages/$1" | python3 -c "import json,sys
d=json.load(sys.stdin)
try: print($2)
except Exception: print('')" 2>/dev/null
}

# 0) 夹具：本机 HTTP 服务（成功页 / 先 500 后 200 / 7 跳重定向 / 非 HTML / 404 / 空页）
cat > "$TMP/fixture.py" <<'PY'
import base64, http.server, json, sys

COUNTER = {"flaky": 0, "once_empty": 0}

PNG_1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
PNG_2 = PNG_1 + b"\n"

OK_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>KH 抓取夹具 KRZ8811</title>
<script>window.__tracker='should-be-stripped';</script>
<style>body{color:red}</style></head><body>
<article><h1>抓取清洗夹具标题</h1>
<p>这是 Knowledge Hub 网页剪藏探针的第一段正文，关键词 KRZ8811 用来验证检索命中。</p>
<p>第二段：网页正文应当被清洗成 Markdown，脚本与样式必须被移除，导航与页脚不应进入正文。</p>
<p>第三段：来源链接与抓取时间要随页面保存，原始网页要作为快照对象留档，可以随时下载回看。</p>
<p>第四段：这一段再重复一次关键词 KRZ8811，确保分块与向量化阶段确实看到了本文。</p>
<table><thead><tr><th>型号</th><th>算力</th></tr></thead>
<tbody><tr><td>RK3588</td><td>6 TOPS</td></tr><tr><td>Jetson</td><td>34 TOPS</td></tr></tbody></table>
<p>图一：<img src="/img/1.png" alt="示意图一" onerror="alert('xss')"></p>
<p>图二：<img src="data:image/svg+xml;base64,PHN2Zy8+" data-src="/img/2.png" alt="示意图二"></p>
<p><a href="javascript:alert(1)">恶意链接</a></p>
</article>
<nav>导航区域不应进入正文</nav>
<script>console.log('SHOULD-NOT-APPEAR-SCRIPT')</script>
</body></html>"""

FLAKY_HTML = """<!doctype html><html><head><meta charset="utf-8"><title>重试夹具 FLAKYZ8822</title></head>
<body><article><h1>先失败后成功的页面</h1>
<p>第一次请求返回 500，队列按 5 秒退避重试，第二次应该成功。关键词 FLAKYZ8822。</p>
<p>这一段补足正文长度，避免 Readability 因为内容太少放弃提取。</p>
</article></body></html>"""


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="text/html; charset=utf-8", extra=None):
        b = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(b)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/ok.html":
            self.send(200, OK_HTML)
        elif p == "/flaky.html":
            COUNTER["flaky"] += 1
            if COUNTER["flaky"] == 1:
                self.send(500, "<html><body>boom</body></html>")
            else:
                self.send(200, FLAKY_HTML)
        elif p == "/stats":
            self.send(200, json.dumps(COUNTER), "application/json")
        elif p.startswith("/hop/"):
            n = int(p[len("/hop/"):].split(".")[0] or 0)
            if n <= 0:
                self.send(200, OK_HTML)
            else:
                self.send(302, "", extra={"location": f"/hop/{n-1}"})
        elif p in ("/img/1.png", "/img/2.png"):
            self.send(200, PNG_1 if p.endswith("1.png") else PNG_2, "image/png")
        elif p == "/bin.dat":
            self.send(200, b"\x00\x01binary-payload", "application/octet-stream")
        elif p == "/blank.html":
            self.send(200, b"")
        elif p == "/once-empty.html":
            # 首次空白（终态 CRAWL_EMPTY、页面置 failed），之后正常，用来验证失败页重试。
            COUNTER["once_empty"] += 1
            if COUNTER["once_empty"] == 1:
                self.send(200, b"")
            else:
                self.send(200, OK_HTML)
        else:
            self.send(404, "<html><body>not found</body></html>")


http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
python3 "$TMP/fixture.py" "$FIXPORT" >/dev/null 2>&1 &
FIXPID=$!
ready=""
for _ in $(seq 1 30); do
  curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$FIXPORT/blank.html" && { ready=yes; break; }
  sleep 0.3
done
[ -n "$ready" ] || { echo "夹具服务未就绪"; exit 1; }
ok "C-00 夹具就绪（127.0.0.1:$FIXPORT）"

# 1) 线上栈以允许私网重启，登录后记录并改写白名单
RESTARTED_ONCE=1
if ! restart_stack 1; then
  echo "重启失败，见 /tmp/kh-crawl-start.log"; exit 1
fi
probe_login || exit 1
SPACE=$(curl -s -b "$KH_JAR" "$KH_BASE/spaces" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ -n "$SPACE" ] || { echo "取不到空间 id"; exit 1; }
ORIG_WHITELIST=$(curl -s -b "$KH_JAR" "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["crawl"]["whitelist"],ensure_ascii=False))')

r=$(patch /admin/settings '{"crawl":{"whitelist":[]}}')
r=$(post /clips "{\"spaceId\":\"$SPACE\",\"url\":\"http://127.0.0.1:$FIXPORT/ok.html\"}")
if [ "${r%%$'\t'*}" = "400" ] && printf '%s' "$r" | grep -q "白名单为空"; then
  ok "C-01 白名单为空拒绝提交（400）"
else
  no "C-01 白名单为空拒绝提交" "${r:0:200}"
fi

r=$(patch /admin/settings "{\"crawl\":{\"whitelist\":[\"127.0.0.1\"]}}")
[ "${r%%$'\t'*}" = "200" ] || { echo "白名单写入失败：${r:0:200}"; exit 1; }

# 2) 单条剪藏：提交 202 → 抓取清洗 → 快照 → 写回 → 索引
r=$(post /clips "{\"spaceId\":\"$SPACE\",\"url\":\"http://127.0.0.1:$FIXPORT/ok.html\"}")
code=${r%%$'\t'*}
body=${r#*$'\t'}
PAGE=$(jget "$body" "d['items'][0]['pageId']")
JOB=$(jget "$body" "d['items'][0]['jobId']")
if [ "$code" = "202" ] && [ -n "$PAGE" ] && [ -n "$JOB" ]; then
  ok "C-02 单条剪藏提交 202（page=${PAGE:0:8} job=${JOB:0:8}）"
else
  no "C-02 单条剪藏提交 202" "${r:0:220}"
  exit 1
fi
CREATED="$PAGE"

st=$(wait_job "$JOB" 40)
if printf '%s' "$st" | grep -q "^ready"; then
  ok "C-03 抓取任务 ready"
else
  no "C-03 抓取任务 ready" "${st:0:160}"
fi

typ=$(page_field "$PAGE" "d['type']")
cstat=$(page_field "$PAGE" "d['content'].get('status')")
curl_=$(page_field "$PAGE" "d['content'].get('url')")
furl=$(page_field "$PAGE" "d['content'].get('finalUrl')")
if [ "$typ" = "webclip" ] && [ "$cstat" = "ready" ] && [ "$curl_" = "http://127.0.0.1:$FIXPORT/ok.html" ] && [ "$furl" = "http://127.0.0.1:$FIXPORT/ok.html" ]; then
  ok "C-04 页面为 webclip 且保留来源链接（status=ready）"
else
  no "C-04 页面为 webclip 且保留来源链接" "type=$typ status=$cstat url=$curl_ final=$furl"
fi

title=$(page_field "$PAGE" "d['title']")
md=$(page_field "$PAGE" "d['content'].get('markdown')")
if [ "$title" = "KH 抓取夹具 KRZ8811" ] && printf '%s' "$md" | grep -q "KRZ8811"; then
  ok "C-05 标题与清洗后正文写回（$title）"
else
  no "C-05 标题与清洗后正文写回" "title=$title md=${md:0:120}"
fi
if printf '%s' "$md" | grep -qE "SHOULD-NOT-APPEAR-SCRIPT|__tracker|<script|<style"; then
  no "C-06 脚本/样式/导航已剔除" "正文残留在 $md"
else
  ok "C-06 脚本/样式/导航已剔除"
fi

fat=$(page_field "$PAGE" "d['content'].get('fetchedAt') or ''")
if [ -n "$fat" ] && [ "$fat" != "None" ]; then
  ok "C-07 抓取时间已记录（$fat）"
else
  no "C-07 抓取时间已记录" "fetchedAt=$fat"
fi

sha=$(page_field "$PAGE" "d['content'].get('snapshot',{}).get('sha256') or ''")
obj=$(page_field "$PAGE" "d['content'].get('snapshot',{}).get('objectId') or ''")
bytes=$(page_field "$PAGE" "d['content'].get('snapshot',{}).get('bytes') or 0")
got_sha=""
if [ -n "$obj" ]; then
  curl -s -b "$KH_JAR" -o "$TMP/snap.html" "$KH_BASE/pages/$PAGE/objects/$obj/download"
  got_sha=$(sha256sum "$TMP/snap.html" | cut -d' ' -f1)
fi
if [ -n "$sha" ] && [ "$sha" = "$got_sha" ] && [ "$(stat -c%s "$TMP/snap.html" 2>/dev/null || echo 0)" = "$bytes" ]; then
  ok "C-08 网页快照入库且字节一致（$bytes B）"
else
  no "C-08 网页快照入库且字节一致" "sha=$sha got=$got_sha bytes=$bytes"
fi
role=$(page_field "$PAGE" "'snapshot' if any(o.get('role')=='snapshot' for o in (d.get('objects') or [])) else 'none'")
if [ "$role" = "snapshot" ]; then
  ok "C-09 快照以 snapshot 角色挂在页面上"
else
  no "C-09 快照以 snapshot 角色挂在页面上" "role=$role"
fi

hits=""
for _ in $(seq 1 6); do
  sleep 5
  curl -s -b "$KH_JAR" -G --data-urlencode "q=KRZ8811" --data-urlencode "limit=20" "$KH_BASE/search" | grep -q "$PAGE" && { hits=yes; break; }
done
if [ -n "$hits" ]; then ok "C-10 剪藏正文可检索（q=KRZ8811 命中本页）"; else no "C-10 剪藏正文可检索" "30 秒内未见 page=$PAGE"; fi

# 3) 批量：重试 / 重定向超限 / 非 HTML / 404 / 空白页 + 非白名单
FBODY=$(python3 -c 'import json,sys
base=sys.argv[1]
print(json.dumps({"spaceId":sys.argv[2],"urls":[
 base+"/flaky.html", base+"/hop/6.html", base+"/bin.dat", base+"/404.html", base+"/blank.html",
 "https://example.com/not-whitelisted"]}))' "http://127.0.0.1:$FIXPORT" "$SPACE")
r=$(post /crawls "$FBODY")
code=${r%%$'\t'*}
body=${r#*$'\t'}
n_items=$(jget "$body" "len(d['items'])")
n_rej=$(jget "$body" "len(d['rejected'])")
rej_code=$(jget "$body" "d['rejected'][0]['code'] if d.get('rejected') else ''")
if [ "$code" = "202" ] && [ "$n_items" = "5" ] && [ "$n_rej" = "1" ] && [ "$rej_code" = "CRAWL_HOST_NOT_ALLOWED" ]; then
  ok "C-11 批量提交 202（5 入队 / 1 非白名单拒绝）"
else
  no "C-11 批量提交 202" "code=$code items=$n_items rejected=$n_rej rej=$rej_code"
fi
J_FLAKY=$(jget "$body" "d['items'][0]['jobId']")
J_HOP=$(jget "$body" "d['items'][1]['jobId']")
J_BIN=$(jget "$body" "d['items'][2]['jobId']")
J_404=$(jget "$body" "d['items'][3]['jobId']")
J_BLANK=$(jget "$body" "d['items'][4]['jobId']")
P_FLAKY=$(jget "$body" "d['items'][0]['pageId']")
P_HOP=$(jget "$body" "d['items'][1]['pageId']")
P_BIN=$(jget "$body" "d['items'][2]['pageId']")
P_404=$(jget "$body" "d['items'][3]['pageId']")
P_BLANK=$(jget "$body" "d['items'][4]['pageId']")
CREATED="$PAGE $P_FLAKY $P_HOP $P_BIN $P_404 $P_BLANK"

st=$(wait_job "$J_FLAKY" 40)
md=$(page_field "$P_FLAKY" "d['content'].get('markdown')")
tries=$(curl -s "http://127.0.0.1:$FIXPORT/stats" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("flaky",0))')
if printf '%s' "$st" | grep -q "^ready" && printf '%s' "$md" | grep -q "FLAKYZ8822" && [ "$tries" -ge 2 ] 2>/dev/null; then
  ok "C-12 500→重试→成功（夹具被请求 $tries 次）"
else
  no "C-12 500→重试→成功" "job=${st:0:100} tries=$tries"
fi

st=$(wait_job "$J_HOP" 40)
pst=$(page_field "$P_HOP" "d['content'].get('status') or ''")
pec=$(page_field "$P_HOP" "d['content'].get('error',{}).get('code') or ''")
if printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "CRAWL_TOO_MANY_REDIRECTS" && [ "$pst" = "failed" ] && [ "$pec" = "CRAWL_TOO_MANY_REDIRECTS" ]; then
  ok "C-13 重定向超限落 failed/CRAWL_TOO_MANY_REDIRECTS（页面同步置 failed）"
else
  no "C-13 重定向超限落 failed" "job=${st:0:100} page=$pst/$pec"
fi

st=$(wait_job "$J_BIN" 40)
if printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "CRAWL_UNSUPPORTED_CONTENT"; then
  ok "C-14 非 HTML 内容落 failed/CRAWL_UNSUPPORTED_CONTENT"
else
  no "C-14 非 HTML 内容落 failed" "${st:0:120}"
fi

st=$(wait_job "$J_404" 40)
if printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "CRAWL_HTTP_STATUS"; then
  ok "C-15 404 落 failed/CRAWL_HTTP_STATUS"
else
  no "C-15 404 落 failed" "${st:0:120}"
fi

st=$(wait_job "$J_BLANK" 40)
if printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "CRAWL_EMPTY"; then
  ok "C-16 空白响应落 failed/CRAWL_EMPTY"
else
  no "C-16 空白响应落 failed" "${st:0:120}"
fi

# 3.5) 终态失败页可手动重试复活：首轮空白 → 页 status=failed → /jobs/:id/retry → ready。
#      回归「persistClip 只认 fetching 导致重试永远写不进去」。
r=$(post /clips "{\"spaceId\":\"$SPACE\",\"url\":\"http://127.0.0.1:$FIXPORT/once-empty.html\"}")
code=${r%%$'\t'*}
body=${r#*$'\t'}
P_OE=$(jget "$body" "d['items'][0]['pageId']")
J_OE=$(jget "$body" "d['items'][0]['jobId']")
st=$(wait_job "$J_OE" 40)
pst=$(page_field "$P_OE" "d['content'].get('status') or ''")
if [ "$code" = "202" ] && printf '%s' "$st" | grep -q "^failed" && printf '%s' "$st" | grep -q "CRAWL_EMPTY" && [ "$pst" = "failed" ]; then
  r2=$(post "/jobs/$J_OE/retry" '{}')
  J_OE2=$(jget "${r2#*$'\t'}" "d['jobId']")
  st2=$(wait_job "$J_OE2" 60)
  md=$(page_field "$P_OE" "d['content'].get('markdown') or ''")
  pst2=$(page_field "$P_OE" "d['content'].get('status') or ''")
  if printf '%s' "$st2" | grep -q "^ready" && [ "$pst2" = "ready" ] && printf '%s' "$md" | grep -q "KRZ8811"; then
    ok "C-27 失败页重试后复活（failed→ready）"
  else
    no "C-27 失败页重试后复活" "job=${st2:0:100} page=$pst2 md=${md:0:80}"
  fi
else
  no "C-27 失败页重试后复活" "提交/首轮失败异常 code=$code st=${st:0:100} page=$pst"
fi
CREATED="$CREATED $P_OE"

# 4) 限频：用非白名单链接把配额烧满（不建页）。前面已消耗 8 个（C-02、C-27 各一条 + C-11 六条），
#    再补 22 个凑满 30，第 31 个链接必须 429。
mk_urls() { python3 -c 'import json,sys
print(json.dumps({"spaceId":sys.argv[1],"urls":[f"https://blocked{i}.example/{sys.argv[2]}" for i in range(int(sys.argv[3]))]}))' "$SPACE" "$1" "$2"; }
post /crawls "$(mk_urls a 10)" >/dev/null
post /crawls "$(mk_urls b 10)" >/dev/null
post /crawls "$(mk_urls c 2)" >/dev/null
r=$(post /clips "{\"spaceId\":\"$SPACE\",\"url\":\"http://127.0.0.1:$FIXPORT/ok.html\"}")
if [ "${r%%$'\t'*}" = "429" ] && printf '%s' "$r" | grep -q "CRAWL_RATE_LIMITED"; then
  ok "C-17 限频生效（第 31 个链接 429 CRAWL_RATE_LIMITED）"
else
  no "C-17 限频生效" "${r:0:200}"
fi

# 5) 回到缺省配置（不允许私网）重启：白名单仍指向 127.0.0.1，提交必须被 SSRF 拦下
RESTARTED_ONCE=0
if restart_stack 0; then
  probe_login || exit 1
  r=$(post /clips "{\"spaceId\":\"$SPACE\",\"url\":\"http://127.0.0.1:$FIXPORT/ok.html\"}")
  code=${r%%$'\t'*}
  body=${r#*$'\t'}
  n_items=$(jget "$body" "len(d['items'])")
  rej_code=$(jget "$body" "d['rejected'][0]['code'] if d.get('rejected') else ''")
  if [ "$code" = "202" ] && [ "$n_items" = "0" ] && [ "$rej_code" = "CRAWL_PRIVATE_ADDRESS" ]; then
    ok "C-18 私网地址被 SSRF 拦截（202 但 0 入队，CRAWL_PRIVATE_ADDRESS）"
  else
    no "C-18 私网地址被 SSRF 拦截" "code=$code items=$n_items rej=$rej_code"
  fi
else
  no "C-18 私网地址被 SSRF 拦截" "重启失败，见 /tmp/kh-crawl-start.log"
  RESTARTED_ONCE=1
fi

# 6) 恢复白名单并清理夹具页
curl -s -o /dev/null -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X PATCH -d "{\"crawl\":{\"whitelist\":$ORIG_WHITELIST}}" "$KH_BASE/admin/settings"
wl=$(curl -s -b "$KH_JAR" "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["crawl"]["whitelist"],ensure_ascii=False))')
if [ "$wl" = "$ORIG_WHITELIST" ]; then
  ok "C-19 白名单已恢复（$wl）"
else
  no "C-19 白名单已恢复" "期望 $ORIG_WHITELIST 实际 $wl"
fi

# 7) 正文保真：清洗后的 HTML 保留表格，懒加载图片落本地对象并被重写
html=$(page_field "$PAGE" "d['content'].get('html') or ''")
dl=$(page_field "$PAGE" "d['content'].get('images',{}).get('downloaded') or 0")
localn=$(printf '%s' "$html" | grep -o "/pages/$PAGE/objects/[0-9a-f-]\{8,\}/preview" | wc -l)
if printf '%s' "$html" | grep -q "<table" && printf '%s' "$html" | grep -q "RK3588"; then
  ok "C-20 正文 HTML 保留表格结构"
else
  no "C-20 正文 HTML 保留表格结构" "html=${html:0:160}"
fi

if [ "$dl" = "2" ] && [ "$localn" = "2" ]; then
  ok "C-21 懒加载图片本地化并重写 src（2/2）"
else
  no "C-21 懒加载图片本地化并重写 src" "downloaded=$dl localSrc=$localn"
fi

oid=$(printf '%s' "$html" | grep -o "/pages/$PAGE/objects/[0-9a-f-]\{8,\}/preview" | head -1 | sed 's|.*/objects/||; s|/preview||')
rm -f "$TMP/img.bin"
[ -n "$oid" ] && curl -s -b "$KH_JAR" -o "$TMP/img.bin" "$KH_BASE/pages/$PAGE/objects/$oid/preview"
magic=$(head -c 4 "$TMP/img.bin" 2>/dev/null | od -An -tx1 | tr -d ' \n')
if [ "$magic" = "89504e47" ]; then
  ok "C-22 本地图片可按预览地址取回（PNG，$(stat -c%s "$TMP/img.bin") B）"
else
  no "C-22 本地图片可按预览地址取回" "objectId=${oid:0:8} magic=$magic"
fi

if printf '%s' "$html" | grep -qE "onerror|javascript:|<script|<iframe"; then
  no "C-23 正文 HTML 已清洗脚本/事件/危险链接" "残留：$(printf '%s' "$html" | grep -oE "onerror|javascript:|<script|<iframe" | head -1)"
else
  ok "C-23 正文 HTML 已清洗脚本/事件/危险链接"
fi

# 8) 快速加白名单：原子追加、幂等与并发不丢更新
r=$(post /admin/settings/crawl-whitelist '{"hosts":["atomic-one.example","atomic-one.example"]}')
code=${r%%$'\t'*}
wl=$(curl -s -b "$KH_JAR" "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["crawl"]["whitelist"]))')
count_one=$(printf '%s' "$wl" | python3 -c 'import json,sys;print(json.load(sys.stdin).count("atomic-one.example"))')
if [ "$code" = "200" ] && [ "$count_one" = "1" ]; then
  ok "C-24 原子追加白名单且重复域名幂等"
else
  no "C-24 原子追加白名单且重复域名幂等" "code=$code count=$count_one"
fi

post /admin/settings/crawl-whitelist '{"hosts":["atomic-a.example"]}' >"$TMP/append-a" &
p1=$!
post /admin/settings/crawl-whitelist '{"hosts":["atomic-b.example"]}' >"$TMP/append-b" &
p2=$!
wait "$p1"
wait "$p2"
wl=$(curl -s -b "$KH_JAR" "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["crawl"]["whitelist"]))')
if printf '%s' "$wl" | python3 -c 'import json,sys;w=json.load(sys.stdin);sys.exit(0 if "atomic-a.example" in w and "atomic-b.example" in w else 1)'; then
  ok "C-25 并发追加两个域名均保留"
else
  no "C-25 并发追加两个域名均保留" "$wl"
fi

curl -s -o /dev/null -b "$KH_JAR" -H 'content-type: application/json' -H "x-csrf-token: $KH_CSRF" \
  -X PATCH -d "{\"crawl\":{\"whitelist\":$ORIG_WHITELIST}}" "$KH_BASE/admin/settings"
wl=$(curl -s -b "$KH_JAR" "$KH_BASE/admin/settings" | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["crawl"]["whitelist"],ensure_ascii=False))')
if [ "$wl" = "$ORIG_WHITELIST" ]; then
  ok "C-26 原子追加测试后白名单已恢复"
else
  no "C-26 原子追加测试后白名单已恢复" "期望 $ORIG_WHITELIST 实际 $wl"
fi

printf '\nPASS=%d FAIL=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]