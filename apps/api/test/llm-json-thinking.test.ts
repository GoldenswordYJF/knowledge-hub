import test from "node:test";
import assert from "node:assert/strict";
import { jsonCompletion } from "../src/knowledge/llm-json";

function stubFetch(): { body: () => Record<string, unknown>; restore: () => void } {
  const original = globalThis.fetch;
  let captured: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    captured = JSON.parse(init?.body ?? "{}");
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "{\"tasks\":[]}" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { body: () => captured, restore: () => { globalThis.fetch = original; } };
}

test("enableThinking=false 下发 chat_template_kwargs", async () => {
  const stub = stubFetch();
  try {
    await jsonCompletion({
      url: "http://127.0.0.1:9/v1/chat/completions",
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      enableThinking: false,
    });
    assert.deepEqual(stub.body().chat_template_kwargs, { enable_thinking: false });
  } finally {
    stub.restore();
  }
});

test("未指定 enableThinking 时不发 chat_template_kwargs", async () => {
  const stub = stubFetch();
  try {
    await jsonCompletion({
      url: "http://127.0.0.1:9/v1/chat/completions",
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
    });
    assert.equal("chat_template_kwargs" in stub.body(), false);
  } finally {
    stub.restore();
  }
});
