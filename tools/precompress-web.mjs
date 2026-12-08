// 构建后给 dist 里的文本资产旁挂 .br/.gz，供 tools/serve-web.mjs 按 Accept-Encoding 下发。
// 不压 .wasm：WebAssembly.instantiateStreaming 遇上 Content-Encoding 在部分内核会退化成
// 「先整体解码再编译」，反而更慢；而且 wasm 自带压缩，收益不到 5%。
import { readdirSync, statSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { gzipSync, brotliCompressSync, constants } from "node:zlib";
import { extname, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/web/dist");
const TEXT_EXT = new Set([".js", ".mjs", ".cjs", ".css", ".html", ".svg", ".json", ".xml", ".txt", ".map"]);
const MIN_BYTES = 1024;
const MIN_SAVING = 0.05;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (TEXT_EXT.has(extname(name).toLowerCase()) && st.size >= MIN_BYTES) out.push(p);
  }
  return out;
}

if (!existsSync(root)) {
  console.error(`[precompress] dist 不存在：${root}（先跑 vite build）`);
  process.exit(2);
}

let stale = 0;
for (const p of [...walk(root), ...listSidecars(root)]) {
  if (p.endsWith(".gz") || p.endsWith(".br")) continue;
  const raw = readFileSync(p);
  for (const [suffix, buf] of [
    [".br", brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } })],
    [".gz", gzipSync(raw, { level: 9 })],
  ]) {
    const target = p + suffix;
    if (buf.length >= raw.length * (1 - MIN_SAVING)) {
      if (existsSync(target)) rmSync(target);
      continue;
    }
    writeFileSync(target, buf);
  }
}
for (const s of listSidecars(root)) {
  const origin = s.replace(/\.(gz|br)$/, "");
  if (!existsSync(origin) || !TEXT_EXT.has(extname(origin).toLowerCase())) {
    rmSync(s);
    stale += 1;
  }
}

function listSidecars(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listSidecars(p));
    else if (/\.(gz|br)$/.test(name)) out.push(p);
  }
  return out;
}

let raw = 0;
let br = 0;
let gz = 0;
for (const p of walk(root)) {
  raw += statSync(p).size;
  if (existsSync(p + ".br")) br += statSync(p + ".br").size;
  if (existsSync(p + ".gz")) gz += statSync(p + ".gz").size;
}
const files = walk(root).length;
console.log(
  `[precompress] ${files} 个文本资产，原始 ${raw} B → br ${br} B / gzip ${gz} B（可压者），清理陈旧旁挂 ${stale} 个`,
);
