// 流式客户端 / 限流重试探针（不碰现网配置，起本地假上游）。
// 覆盖：限流 429 单次延迟重试、重试仍失败上抛状态码、关思考的落体字段、
//       纯思维链流不被误判首 token 超时、finish_reason=length 标记截断。
// 运行（WSL 内）：
//   wsl.exe -d ubuntu-fpga -- bash -lc 'cd /mnt/d/Models/knowledge-hub && pnpm --filter @kh/api exec tsx ../../tools/probe-chat-stream.mts'
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";

process.env.DATABASE_URL ??= "postgresql://kh:change_me_pg@localhost:5432/kh";

const { streamCompletion, ChatStreamError } = await import("../apps/api/src/ai/chat-client");
const { AiService } = await import("../apps/api/src/ai/ai.service");

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  =${detail}` : ""}`); }
  else { fail++; console.log(`FAIL  ${name}  ${detail}`); }
}

type Mode = { kind: "429-then-ok" | "429-always" | "reasoning-only" | "normal"; bodies: string[] };
let mode: Mode = { kind: "normal", bodies: [] };

function sse(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    mode.bodies.push(raw);
    if (mode.kind.startsWith("429")) {
      if (mode.kind === "429-then-ok" && mode.bodies.length > 1) {
        return sse(res, [{ choices: [{ delta: { content: "答案 [c1]" }, finish_reason: "stop" }] }]);
      }
      res.writeHead(429, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "memory pressure" } }));
    }
    if (mode.kind === "reasoning-only") {
      return sse(res, [
        { choices: [{ delta: { reasoning_content: "先想一段很长的思路" } }] },
        { choices: [{ delta: { reasoning_content: "再继续想" } }] },
        { choices: [{ delta: {}, finish_reason: "length" }] },
      ]);
    }
    return sse(res, [
      { choices: [{ delta: { content: "正文" } }] },
      { choices: [{ delta: { content: "段落" }, finish_reason: "stop" }] },
    ]);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

const svc = Object.create(AiService.prototype) as unknown as {
  streamOnce(route: unknown, messages: unknown, signal: AbortSignal, send: (e: string, d: unknown) => void): Promise<{ text: string; truncated: boolean }>;
};
(svc as { log: unknown }).log = { log: () => {}, warn: () => {}, error: () => {} };
const route = (params: Record<string, unknown>) => ({ apiBaseUrl: base, apiKey: undefined, model: "fake", params });
const messages = [{ role: "user" as const, content: "问题" }];
const nop = () => {};

// —— CS-01/02 限流：等一轮重试；重试仍 429 则带着状态码上抛 ——
mode = { kind: "429-then-ok", bodies: [] };
const t0 = Date.now();
const retried = await (svc.streamOnce as (r: unknown, m: unknown, s: AbortSignal, send: unknown) => Promise<{ text: string }>)(
  route({}), messages, new AbortController().signal, nop);
const waited = Date.now() - t0;
check("CS-01 429 后延迟重试一次即成功", mode.bodies.length === 2 && retried.text === "答案 [c1]", `请求=${mode.bodies.length} 等待=${waited}ms`);
check("CS-02 重试前的等待不小于限流窗口", waited >= 7_000, `waited=${waited}ms`);

mode = { kind: "429-always", bodies: [] };
const err = await (svc.streamOnce as (r: unknown, m: unknown, s: AbortSignal, send: unknown) => Promise<unknown>)(
  route({}), messages, new AbortController().signal, nop).then(() => null, (e) => e);
check("CS-03 持续 429 上抛且带状态码", err instanceof ChatStreamError && err.status === 429 && mode.bodies.length === 2,
  `kind=${err?.kind} status=${err?.status} 请求=${mode.bodies.length}`);

// —— CS-04/05 关思考的落体字段（路由可覆盖） ——
mode = { kind: "normal", bodies: [] };
await (svc.streamOnce as (r: unknown, m: unknown, s: AbortSignal, send: unknown) => Promise<unknown>)(route({}), messages, new AbortController().signal, nop);
const defaultBody = JSON.parse(mode.bodies[0]!);
check("CS-04 问答默认关闭思考", defaultBody.chat_template_kwargs?.enable_thinking === false,
  JSON.stringify(defaultBody.chat_template_kwargs));
mode = { kind: "normal", bodies: [] };
await (svc.streamOnce as (r: unknown, m: unknown, s: AbortSignal, send: unknown) => Promise<unknown>)(
  route({ enable_thinking: true }), messages, new AbortController().signal, nop);
check("CS-05 路由显式开启思考时被尊重", JSON.parse(mode.bodies[0]!).chat_template_kwargs?.enable_thinking === true);

// —— CS-06/07 客户端对思维链与截断的判定 ——
mode = { kind: "reasoning-only", bodies: [] };
const reasoning = await streamCompletion({
  url: `${base}/chat/completions`, model: "fake", messages, signal: new AbortController().signal,
  firstTokenMs: 300, hardMs: 5_000, onDelta: nop,
});
check("CS-06 纯思维链不算首 token 超时", reasoning.text === "" && reasoning.truncated === true,
  `text=${reasoning.text.length}ch truncated=${reasoning.truncated}`);
mode = { kind: "normal", bodies: [] };
const normal = await streamCompletion({
  url: `${base}/chat/completions`, model: "fake", messages, signal: new AbortController().signal,
  firstTokenMs: 300, hardMs: 5_000, onDelta: nop,
});
check("CS-07 正常收口不标截断", normal.text === "正文段落" && normal.truncated === false);

// —— CS-08 取消即时中止：等待窗口内 abort 不再发第二个请求 ——
mode = { kind: "429-always", bodies: [] };
const ctrl = new AbortController();
setTimeout(() => ctrl.abort(), 1_000);
const cancelled = await (svc.streamOnce as (r: unknown, m: unknown, s: AbortSignal, send: unknown) => Promise<unknown>)(
  route({}), messages, ctrl.signal, nop).then(() => "resolved", (e) => (e instanceof ChatStreamError ? "stream" : "aborted"));
check("CS-08 限流等待中取消不再重试", mode.bodies.length === 1 && cancelled === "aborted",
  `请求=${mode.bodies.length} 结果=${cancelled}`);

server.close();
assert.equal(fail, 0);
console.log(`\nCS 流式探针：PASS=${pass} FAIL=${fail}`);
