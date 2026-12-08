// 局域网静态站点 + API 反代（Windows 侧运行，WSL 内 API 监听 :4000）。
// 用法：node tools/serve-web.mjs [port] [apiBase]
import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { basename, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../apps/web/dist", import.meta.url)));
// 安卓安装包与发布清单由 tools/publish-android-apk.mjs 写入 repo 根 releases/，.apk 不入库。
const releasesRoot = resolve(fileURLToPath(new URL("../releases", import.meta.url)));
const port = Number(process.argv[2] ?? process.env.PORT ?? 5173);
const apiBase = new URL(process.argv[3] ?? process.env.KH_API ?? "http://127.0.0.1:4000");
const API_PREFIXES = [
  "/auth", "/spaces", "/pages", "/search", "/ai", "/admin", "/invites", "/uploads", "/jobs", "/health",
  "/notifications", "/approvals", "/crawls", "/clips", "/graph", "/knowledge",
];
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  // 三期：wasm 的 MIME 错了 instantiateStreaming 会直接拒收，xml/mjs 是 viewer 子集要载的。
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".apk": "application/vnd.android.package-archive",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  // /admin、/pages/:id 既是 SPA 路由又是 API 前缀；浏览器导航 Accept: text/html 时走前端。
  // 例外：/pages/:id/objects/... 是原文件字节（iframe/下载也发 text/html），必须始终反代。
  const wantsHtml = req.method === "GET" && (req.headers.accept ?? "").includes("text/html");
  const isObjectStream = /^\/pages\/[^/]+\/objects\/[^/]+(\/|$)/.test(url.pathname);
  const isVersionedApi = url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/");
  if (isVersionedApi || ((!wantsHtml || isObjectStream) && API_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`)))) {
    proxy(req, res, url);
    return;
  }
  if (url.pathname === "/releases" || url.pathname.startsWith("/releases/")) {
    serveRelease(url.pathname, req, res);
    return;
  }
  serveStatic(url.pathname, res, req);
});

function proxy(req, res, url) {
  const target = new URL(apiBase);
  target.pathname = url.pathname;
  target.search = url.search;
  const headers = { ...req.headers, host: target.host };
  const upstream = http.request(
    target,
    { method: req.method, headers, agent: false },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    console.warn(`[kh-web] proxy error ${req.method} ${url.pathname}: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ code: "API_UNAVAILABLE", message: `API 不可达：${err.message}` }));
  });
  req.pipe(upstream);
}

function serveRelease(pathname, req, res) {
  const method = (req.method ?? "GET").toUpperCase();
  const headOnly = method === "HEAD";
  if (method !== "GET" && !headOnly) {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  let rel;
  try {
    // pathname 已含 /releases 挂载前缀，落盘路径要剥掉它再拼 releasesRoot。
    rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "").replace(/^releases(?=[/\\]|$)/, "");
  } catch {
    res.writeHead(400).end("bad path");
    return;
  }
  const file = join(releasesRoot, rel);
  if (file !== releasesRoot && !file.startsWith(`${releasesRoot}${sep}`)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
    return;
  }
  const ext = extname(file);
  const headers = {
    "content-type": MIME[ext] ?? "application/octet-stream",
    // latest.json 决定 APP 是否提示升级，必须每次取新；安装包文件名带版本号，可长缓存。
    "cache-control": ext === ".json" ? "no-cache" : "public, max-age=3600",
    "content-length": String(statSync(file).size),
  };
  if (ext === ".apk") headers["content-disposition"] = `attachment; filename="${basename(file)}"`;
  // 清单走 HttpURLConnection 直取，无需 ACAO；这里放开仅为便于网页调试。
  if (ext === ".json") headers["access-control-allow-origin"] = "*";
  res.writeHead(200, headers);
  if (headOnly) return res.end();
  createReadStream(file).pipe(res);
}

function serveStatic(pathname, res, req) {
  const headOnly = (req.method ?? "GET").toUpperCase() === "HEAD";
  const acceptEncoding = String(req.headers["accept-encoding"] ?? "").toLowerCase();
  let rel;
  try {
    rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
  } catch {
    res.writeHead(400).end("bad path");
    return;
  }
  let file = join(root, rel);
  if (file !== root && !file.startsWith(`${root}${sep}`)) {
    res.writeHead(403).end();
    return;
  }
  const ext = extname(file);
  // 带扩展名的路径缺失就真 404：回退 index.html 会让「资产没落盘」伪装成 200，
  // 动态 import 变成 SyntaxError，离线资产清单探针也就永远测不出缺件。
  if ((!existsSync(file) || statSync(file).isDirectory()) && !ext) {
    file = join(root, "index.html");
    if (!existsSync(file)) {
      res.writeHead(404).end("not built");
      return;
    }
    res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-cache" });
    if (headOnly) return res.end();
    return createReadStream(file).pipe(res);
  }
  if (!existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
    return;
  }
  const headers = {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
  };
  // viewer 帧跑在 sandbox="allow-scripts"（无 allow-same-origin）里，是 opaque origin：
  // 帧内对自己托管域的 XHR（resources/dia_zh.txt）也按跨源处理，缺 ACAO 会 ERR_FAILED（R-1007）。
  const offlineViewer = `${join(root, "viewer-assets", "drawio")}${sep}`;
  if (file.startsWith(offlineViewer)) headers["access-control-allow-origin"] = "*";
  // 预压缩旁挂优先（tools/precompress-web.mjs 产出）：编码响应一律不带 Range，
  // 因为 .gz/.br 的字节偏移与解压流偏移不同义，混用会静默返回错位内容。
  const sidecar = [".br", ".gz"].find(
    (s) => (s === ".br" ? acceptEncoding.includes("br") : acceptEncoding.includes("gzip")) && existsSync(file + s),
  );
  headers["content-length"] = String(statSync(sidecar ? file + sidecar : file).size);
  if (sidecar) {
    // 编码名不是文件后缀：写成 "gz" 浏览器不认，会当乱码渲染。
    headers["content-encoding"] = sidecar === ".gz" ? "gzip" : "br";
    headers.vary = "Accept-Encoding";
  }
  res.writeHead(200, headers);
  if (headOnly) return res.end();
  createReadStream(sidecar ? file + sidecar : file).pipe(res);
}

server.listen(port, "0.0.0.0", () => {
  console.log(`[kh-web] http://0.0.0.0:${port} -> ${apiBase} (static ${root})`);
});