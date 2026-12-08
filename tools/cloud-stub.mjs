// 本地「云端」OpenAI 兼容桩：只用于审批/出网探针，不参与生产。
// 监听 127.0.0.1:<PORT>，提供 /models 与 /chat/completions（SSE）。
import http from "node:http";

const port = Number(process.env.PORT ?? 18080);
const model = process.env.MODEL ?? "cloud-test-1";

const server = http.createServer((req, res) => {
  const url = req.url ?? "";
  if (req.method === "GET" && /\/models$/.test(url)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
    return;
  }
  if (req.method === "POST" && /\/chat\/completions$/.test(url)) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (text) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`;
      res.write(chunk("云端口回答"));
      setTimeout(() => {
        res.write(chunk("：审批已生效。"));
        res.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      }, 80);
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(port, "127.0.0.1", () => console.log(`[cloud-stub] http://127.0.0.1:${port} model=${model}`));