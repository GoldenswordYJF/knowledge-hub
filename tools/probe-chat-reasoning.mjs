// 复刻线上「引用校验重试后无正文」的场景：整页资料 + max_tokens=1500 流式问答。
// 分别跑 默认 / reasoning_effort=none / chat_template_kwargs.enable_thinking=false，
// 统计 reasoning_content 与 content 字符数、finish_reason、耗时。
const BASE = process.env.KH_CHAT_BASE ?? "http://127.0.0.1:8080/v1";
const MODEL = process.env.KH_CHAT_MODEL ?? "bonsai2.5-27b";
const PAGE_ID = process.env.KH_PAGE_ID ?? "01a21b67-bd0a-79df-9bb2-0cfaca5fa3bd";

import { execFileSync } from "node:child_process";

function psql(sql) {
  const out = execFileSync("wsl.exe", ["-d", "ubuntu-fpga", "--", "docker", "exec", "kh-pg",
    "psql", "-U", "kh", "-d", "kh", "-At", "-c", sql], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.replace(/\r/g, "");
}

const material = psql(
  `SELECT string_agg(regexp_replace(text, '\\s+', ' ', 'g'), E'\\n' ORDER BY ordinal)
     FROM chunks WHERE page_id = '${PAGE_ID}'
       AND index_version = (SELECT index_version FROM pages WHERE id = '${PAGE_ID}')
     LIMIT 1`,
).trim();
const question = "这款 CMOS 像素结构是怎么完成光电转换的？";
const messages = [
  { role: "system", content: "你是严谨的知识库问答助手，回答必须带 [n] 引用。" },
  { role: "user", content: `资料：\n${material.slice(0, 60000)}\n\n问题：${question}` },
];

async function run(label, extra) {
  const t0 = Date.now();
  const res = await fetch(`${BASE.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages, stream: true, temperature: 0.2, max_tokens: 1500, ...extra }),
  });
  if (!res.ok) {
    console.log(`${label}: HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
    return;
  }
  let content = 0, reasoning = 0, finish = "-", usage = null, firstContentMs = -1, chunks = 0;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const p = line.slice(5).trim();
      if (!p || p === "[DONE]") continue;
      let j;
      try { j = JSON.parse(p); } catch { continue; }
      chunks++;
      const ch = j.choices?.[0];
      if (ch?.finish_reason) finish = ch.finish_reason;
      if (j.usage) usage = j.usage;
      const c = ch?.delta?.content;
      if (typeof c === "string" && c) { if (firstContentMs < 0) firstContentMs = Date.now() - t0; content += c.length; }
      const r = ch?.delta?.reasoning_content ?? ch?.delta?.reasoning;
      if (typeof r === "string" && r) reasoning += r.length;
    }
  }
  const ms = Date.now() - t0;
  console.log(`${label}: content=${content}ch reasoning=${reasoning}ch finish=${finish} firstContent=${firstContentMs}ms total=${ms}ms events=${chunks} usage=${JSON.stringify(usage)}`);
}

const materialChars = material.length;
console.log(`page=${PAGE_ID} material=${materialChars}ch (~${Math.round(materialChars / 2.2)} tokens est)`);
await run("A 默认(线上现状)          ", {});
await run("B reasoning_effort=none  ", { reasoning_effort: "none" });
await run("C enable_thinking=false  ", { chat_template_kwargs: { enable_thinking: false } });
