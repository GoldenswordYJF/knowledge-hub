// 三期 T0 探针：静态服务层的离线资产承重项。
// 断言的是「资产缺件必须真 404、wasm 必须有正确 MIME、预压缩必须真生效、编码响应不得同时带 Range」。
// 用法：node tools/probe-viewer-static.mjs [port]
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync, gunzipSync } from "node:zlib";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(repo, "apps/web/dist");
const port = Number(process.argv[2] ?? 5199);
const fix = join(dist, "__probe__");

let pass = 0;
let fail = 0;
function ok(name, cond, extra = "") {
  if (cond) {
    pass += 1;
    console.log(`PASS ${name}${extra ? ` :: ${extra}` : ""}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ` :: ${extra}` : ""}`);
  }
}

function req(path, headers = {}) {
  return new Promise((res, rej) => {
    const r = http.request(
      { host: "127.0.0.1", port, path, method: "GET", headers: { "accept-encoding": "identity", ...headers }, agent: false },
      (up) => {
        const chunks = [];
        up.on("data", (c) => chunks.push(c));
        up.on("end", () => res({ status: up.statusCode ?? 0, headers: up.headers, body: Buffer.concat(chunks) }));
      },
    );
    r.on("error", rej);
    r.end();
  });
}
function head(path, headers = {}) {
  return new Promise((res, rej) => {
    const r = http.request(
      { host: "127.0.0.1", port, path, method: "HEAD", headers: { ...headers }, agent: false },
      (up) => {
        up.resume();
        up.on("end", () => res({ status: up.statusCode ?? 0, headers: up.headers }));
      },
    );
    r.on("error", rej);
    r.end();
  });
}

if (!existsSync(join(dist, "index.html"))) {
  console.error(`[probe-static] 先构建：${dist} 里没有 index.html`);
  process.exit(2);
}

mkdirSync(join(fix, "sub"), { recursive: true });
createWriteStream(join(fix, "m.wasm")).end(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
// 压不出收益的旁挂会被 precompress 跳过，所以夹具要够大且高度可压；旁挂由探针自己生成，
// 这样「协商逻辑」与「构建期压缩」可以分开验证，不必每次先跑完整 build。
const txtPath = join(fix, "body.txt");
const txtRaw = Buffer.from("kh-viewer-probe-".repeat(200), "utf8");
createWriteStream(txtPath).end(txtRaw);
writeFileSync(`${txtPath}.gz`, gzipSync(txtRaw, { level: 9 }));
writeFileSync(`${txtPath}.br`, brotliCompressSync(txtRaw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));

const server = spawn(process.execPath, [join(repo, "tools/serve-web.mjs"), String(port), "http://127.0.0.1:1"], {
  cwd: repo,
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
server.stdout.on("data", (d) => (out += d));
server.stderr.on("data", (d) => (out += d));
await new Promise((r) => setTimeout(r, 1200));

try {
  const wasm = await req("/__probe__/m.wasm");
  ok("S-01 wasm MIME", wasm.headers["content-type"] === "application/wasm", String(wasm.headers["content-type"]));

  const missJs = await req("/__probe__/absent.js");
  const missHtml = String(missJs.body.subarray(0, 64));
  ok("S-02 缺失 .js 真 404（不被 SPA 回退伪装）", missJs.status === 404 && !missHtml.includes("<!doctype"), `${missJs.status} ${missHtml.slice(0, 20)}`);

  const missWasm = await req("/__probe__/sub/absent.wasm");
  ok("S-03 缺失子目录 .wasm 真 404", missWasm.status === 404, String(missWasm.status));

  const gz = await req("/__probe__/body.txt", { "accept-encoding": "gzip" });
  ok(
    "S-04 gzip 生效且解压后与原文一致",
    gz.headers["content-encoding"] === "gzip" &&
      Number(gz.headers["content-length"]) === statSync(`${txtPath}.gz`).size &&
      gz.body.length === statSync(`${txtPath}.gz`).size &&
      gunzipSync(gz.body).equals(readFileSync(txtPath)),
    `cl=${gz.headers["content-encoding"]}/${gz.headers["content-length"]} raw=${statSync(txtPath).size}`,
  );
  ok("S-05 Vary 存在", gz.headers.vary === "Accept-Encoding", String(gz.headers.vary));

  const ranged = await req("/__probe__/body.txt", { "accept-encoding": "gzip", range: "bytes=0-9" });
  ok(
    "S-06 编码响应忽略 Range（不得 206/错位）",
    ranged.status === 200 && !ranged.headers["content-range"] && ranged.headers["content-encoding"] === "gzip",
    `${ranged.status} cr=${ranged.headers["content-range"]}`,
  );

  const identity = await req("/__probe__/body.txt", { "accept-encoding": "zstd" });
  ok(
    "S-07 客户端不支持 gzip/br 时回 identity 全量",
    identity.headers["content-encoding"] === undefined && identity.body.length === readFileSync(txtPath).length,
    `${identity.body.length} B`,
  );

  const br = await req("/__probe__/body.txt", { "accept-encoding": "gzip, br" });
  ok("S-08 同时支持时优先 brotli", br.headers["content-encoding"] === "br", String(br.headers["content-encoding"]));

  const h = await head("/__probe__/body.txt", { "accept-encoding": "gzip" });
  ok("S-09 HEAD 有长度无 body", h.status === 200 && Number(h.headers["content-length"]) > 0, `cl=${h.headers["content-length"]}`);

  // 浏览器导航才会带 Accept: text/html；不带就被当 API 前缀反代走，回 502 而不是 SPA 页。
  const spa = await req("/pages/01a1fd4e-e2f4-7000-8000-000000000000", {
    "accept-encoding": "gzip",
    accept: "text/html,application/xhtml+xml",
  });
  ok("S-10 SPA 无扩展名路由仍回 HTML 200", spa.status === 200 && String(spa.headers["content-type"]).startsWith("text/html"), `${spa.status} ${spa.headers["content-type"]}`);

  // 主包基线：三期要求「懒加载不得把引擎带进入口 chunk」，这条 INFO 就是后续对比的锚。
  const listing = [];
  (function walk(d) {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (!/\.(gz|br)$/.test(n) && !p.startsWith(fix)) listing.push([p.slice(dist.length + 1).replaceAll("\\", "/"), statSync(p).size]);
    }
  })(dist);
  const entry = listing.filter(([n]) => n.startsWith("assets/") && n.endsWith(".js"));
  // 真实客户端往返：undici fetch 自己带 accept-encoding 并透明解压，头写错这里就会拿到乱码。
  const viaFetch = await fetch(`http://127.0.0.1:${port}/__probe__/body.txt`);
  ok("S-12 fetch 客户端解压后与原文一致", viaFetch.ok && (await viaFetch.text()) === readFileSync(txtPath, "utf8"));

  const wasmFetch = await fetch(`http://127.0.0.1:${port}/__probe__/m.wasm`);
  const wasmBytes = new Uint8Array(await wasmFetch.arrayBuffer());
  ok(
    "S-13 wasm 字节经 HTTP 往返后可被 WebAssembly 接受",
    wasmFetch.headers.get("content-type") === "application/wasm" && WebAssembly.validate(wasmBytes),
    `${wasmBytes.length} B validate=${WebAssembly.validate(wasmBytes)}`,
  );

  // 三期主包不变量：入口 chunk 只准带我们自己的胶水代码，引擎字节一个都不许进。
  // 指纹取自自持资产中段 64 B：引擎一旦被内联进某个 js chunk，这段必然出现，
  // 而按语言的字符串（"mermaid"）不能当指纹——围栏要认语言名，误报会挡住正当代码。
  const ENTRY_BASELINE_BYTES = 359_610; // R-968 基线 355532；T2 加 drawio 胶水后实测 359610（引擎字节仍为 0）
  const ENTRY_BUDGET_BYTES = 4_096; // 后续切片允许的自有胶水代码增量
  const lockPre = JSON.parse(readFileSync(join(repo, "tools/viewer-assets.lock.json"), "utf8"));
  const indexHtml = readFileSync(join(dist, "index.html"), "utf8");
  const entryFiles = [...indexHtml.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  const entryBlob = entryFiles.map((n) => readFileSync(join(dist, n), "utf8")).join("");
  const entryBytes = entryFiles.reduce((a, n) => a + statSync(join(dist, n)).size, 0);
  const allJs = entry.map(([n]) => readFileSync(join(dist, n), "latin1"));
  const engineMarks = listing
    .filter(([n]) => n.startsWith("viewer-assets/") && /\.(js|mjs)$/.test(n))
    .map(([n]) => {
      const b = readFileSync(join(dist, n));
      const at = Math.floor(b.length * 0.4);
      return [n, b.subarray(at, at + 64).toString("latin1")];
    });
  const inlined = engineMarks.filter(([, s]) => s.length === 64 && allJs.some((j) => j.includes(s))).map(([n]) => n);
  ok("S-14a 引擎字节未进入任何 js chunk", inlined.length === 0, inlined.join(",") || `指纹 ${engineMarks.length} 项，入口 ${entryFiles.length} 个 / 全部 ${entry.length} 个 chunk 干净`);
  // 名字指纹只对「引擎还没自持」的切片有意义：T2 之后 drawio 子集已在 public 落地，入口里出现
  // mxGraph 是喂入前的格式嗅探（`<(mxfile|mxGraphModel)`）而非外链，此时该指纹要放行。
  const drawioVendored = lockPre.assets.some((a) => a.target.includes("drawio/js/app.min.js"));
  const marks = [["mxClient", drawioVendored], ["mxgraph", drawioVendored], ["occt", false], ["file-viewer", false]]
    .filter(([, vendored]) => !vendored)
    .filter(([m]) => entryBlob.toLowerCase().includes(m))
    .map(([m]) => m);
  ok("S-14b 入口 chunk 不含未落地引擎的名字指纹", marks.length === 0, marks.join(",") || `${Buffer.byteLength(entryBlob)} B 干净（drawio 自持=${drawioVendored}）`);
  ok("S-14c 入口 chunk 字节预算", entryBytes <= ENTRY_BASELINE_BYTES + ENTRY_BUDGET_BYTES, `${entryBytes} B（基线 ${ENTRY_BASELINE_BYTES} + ${ENTRY_BUDGET_BYTES}）`);

  // 清单里的资产必须真能被服务取到：「本地有文件」≠「运行时拿得到」，中间隔着 public 拷贝与 404 规则。
  const lock = JSON.parse(readFileSync(join(repo, "tools/viewer-assets.lock.json"), "utf8"));
  // target 相对 targetDir（apps/web/public/viewer-assets）：URL = targetDir 去掉 public 前缀 + target。
  const urlBase = `/${lock.targetDir.replace(/^apps\/web\/public\//, "")}`;
  for (const a of lock.assets) {
    const r = await req(`${urlBase}/${a.target}`, { "accept-encoding": "identity" });
    const viaServer = r.status === 200 && r.body.length === a.bytes;
    ok(`S-15 资产可经服务取得 ${a.id}`, viaServer, `${r.status} ${r.body.length}/${a.bytes} B`);
  }

  // 构建期是否真产出旁挂：precompress 接进 build script 之后，这条才是「随构建生效」的证据。
  ok("S-11 构建产物带 .gz 旁挂", listing.some(([n]) => existsSync(join(dist, `${n}.gz`))));
  const biggest = entry.sort((a, b) => b[1] - a[1])[0];
  console.log(
    `INFO 主包基线：dist 文件 ${listing.length} 个，入口 js chunk ${entry.length} 个合计 ${entry.reduce((a, [, s]) => a + s, 0)} B` +
      `（最大 ${biggest?.[0] ?? "-"} = ${biggest?.[1] ?? 0} B）`,
  );
} finally {
  server.kill();
  rmSync(fix, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 300));
  if (!existsSync(join(dist, "index.html"))) console.warn("WARN index.html 不见了");
}
console.log(`PASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
