// 问答链路探针：复现「引用校验重试后没有结果」的线上场景（整页 CMOS 问答），
// 断言模型给出的是带引用的正文，而不是只有占位标记；并记录首正文耗时（关思考是否生效）。
// 运行（WSL 内，API 已起、8080 已加载聊天模型）：
//   wsl.exe -d ubuntu-fpga bash -lc 'cd /mnt/d/Projects/Homework/knowledge-hub && node tools/probe-chat-qa.mjs'
const BASE = process.env.KH_BASE ?? "http://127.0.0.1:4000/api/v1";
const EMAIL = process.env.KH_EMAIL ?? "admin@kh.local";
const PASSWORD = process.env.KH_PASSWORD ?? "change_me_admin";
const PAGE_ID = process.env.KH_PAGE_ID ?? "01a21b67-bd0a-79df-9bb2-0cfaca5fa3bd";
const QUESTION = process.env.KH_QUESTION ?? "CMOS 图像传感器是怎么完成光电转换的？";
const MARKER = "—— 引用校验重试 ——";
// KH_QA_EXPECT_DEGRADED=1：把路由的 max_tokens 压到只够思考（40）+ 开思考，
// 用来验「正文空/截断 → 直接降级、不补占位」这条新路径；跑完必须把路由参数改回去。
const EXPECT_DEGRADED = process.env.KH_QA_EXPECT_DEGRADED === "1";

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}  ${detail}`); }
}

const login = await fetch(`${BASE}/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
const setCookie = login.headers.getSetCookie?.() ?? [];
const pick = (k) => setCookie.map((c) => c.split(";")[0]).filter((c) => c.startsWith(`${k}=`));
const cookie = [...pick("kh_session"), ...pick("kh_csrf")].join("; ");
const csrf = (pick("kh_csrf")[0] ?? "").split("=")[1] ?? "";
check("QA-00 管理员登录", login.status === 200 && !!cookie, `status=${login.status}`);
if (!cookie) { console.log(`\n问答链路探针：PASS=${pass} FAIL=${fail}`); process.exit(1); }

const t0 = Date.now();
const res = await fetch(`${BASE}/ai/page-ask`, {
  method: "POST",
  headers: { "content-type": "application/json", cookie, "x-csrf-token": csrf },
  body: JSON.stringify({ pageId: PAGE_ID, message: QUESTION }),
});
let ev = null;
let text = "";
let firstDeltaMs = -1;
let citations = -1;
let done = null;
let error = null;
let assistantId = null;
if (res.ok && res.body) {
  const dec = new TextDecoder();
  const reader = res.body.getReader();
  let buf = "";
  for (;;) {
    const { done: fin, value } = await reader.read();
    if (fin) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        let d;
        try { d = JSON.parse(line.slice(5).trim()); } catch { continue; }
        if (ev === "meta") assistantId = d.assistantId ?? null;
        else if (ev === "delta") { if (firstDeltaMs < 0) firstDeltaMs = Date.now() - t0; text += d.text ?? ""; }
        else if (ev === "citations") citations = (d.items ?? []).length;
        else if (ev === "done") done = d;
        else if (ev === "error") error = d;
      }
    }
  }
}

const body = text.replace(MARKER, "").trim();
check("QA-01 流式正常收口（无 error 事件）", res.status === 200 && !!done && !error,
  `status=${res.status} error=${error ? `${error.code}:${error.message}` : "-"}`);
check("QA-02 正文非空且不只剩重试占位", body.length >= 80, `out=${body.length}ch raw=${text.length}ch`);
check("QA-03 单页问答不应出现引用校验重试占位", !text.includes(MARKER), text.includes(MARKER) ? "仍补发了占位" : "无占位");
check("QA-04 命中引用", citations >= 1, `citations=${citations}`);
check("QA-05 done.verified 为真", done?.verified === true, `verified=${done?.verified}`);
check(EXPECT_DEGRADED ? "QA-06 空正文按 empty_answer 降级" : "QA-06 未走降级（模型真出了正文）",
  EXPECT_DEGRADED ? done?.degraded === "empty_answer" : !done?.degraded, `degraded=${done?.degraded ?? "-"}`);
check("QA-07 首正文 30s 内到达（关思考生效）", firstDeltaMs > 0 && firstDeltaMs < 30_000,
  `firstDelta=${firstDeltaMs}ms total=${Date.now() - t0}ms`);

console.log(`\n问答链路探针：PASS=${pass} FAIL=${fail}`);
console.log(`正文前 120 字：${body.slice(0, 120).replace(/\s+/g, " ")}`);
process.exit(fail ? 1 : 0);
