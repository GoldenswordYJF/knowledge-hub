// 三期离线资产拉取与校验：构建前跑，把 viewer 引擎字节按清单落到 apps/web/public/viewer-assets。
// 清单是权威：字节或 sha256 对不上就让构建失败——「全离线」的前提是自持内容可核对，
// 而不是运行时能连上某个 CDN。
// 用法：node tools/fetch-viewer-assets.mjs [--check] [--pin] [--only=mermaid]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = join(repo, "tools/viewer-assets.lock.json");
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const pin = args.includes("--pin");
const only = args.map((a) => /^--only=(.+)$/.exec(a)?.[1]).find(Boolean);

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const base = join(repo, lock.targetDir);
const wanted = lock.assets.filter((a) => !only || a.id === only);

if (wanted.length === 0) {
  console.error(`[viewer-assets] 清单里没有 ${only ? `id=${only}` : "任何"} 条目`);
  process.exit(2);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function download(urls) {
  let last = "无可用地址";
  for (const url of urls) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!r.ok) {
        last = `${url} -> HTTP ${r.status}`;
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0) {
        last = `${url} -> 空响应`;
        continue;
      }
      return { buf, url };
    } catch (err) {
      last = `${url} -> ${String(err)}`;
    }
  }
  throw new Error(last);
}

let bad = 0;
let pinned = 0;
for (const a of wanted) {
  const target = join(base, a.target);
  if (existsSync(target)) {
    const buf = readFileSync(target);
    const hash = sha256(buf);
    const bytesOk = buf.length === a.bytes;
    const hashOk = a.sha256 === "PENDING" || a.sha256 === hash;
    if (bytesOk && hashOk && a.sha256 !== "PENDING") {
      console.log(`OK   ${a.id}@${a.version} ${buf.length} B sha=${hash.slice(0, 12)}…`);
      continue;
    }
    if (pin && a.sha256 === "PENDING") {
      a.bytes = buf.length;
      a.sha256 = hash;
      pinned += 1;
      console.log(`PIN  ${a.id} 依据本机已存在字节写入清单 ${buf.length} B sha=${hash}`);
      continue;
    }
    console.log(`MISS ${a.id} 本机字节与清单不符（bytes ${buf.length}/${a.bytes}，sha ${hashOk ? "ok" : hash}）`);
    bad += 1;
    continue;
  }
  if (checkOnly) {
    console.log(`MISS ${a.id} 未落盘：${target}`);
    bad += 1;
    continue;
  }
  const { buf, url } = await download(a.urls);
  const hash = sha256(buf);
  if (a.sha256 !== "PENDING" && hash !== a.sha256) {
    console.error(`FAIL ${a.id} 下载内容 sha=${hash} 与清单 ${a.sha256} 不符（拒绝落盘）`);
    bad += 1;
    continue;
  }
  if (buf.length !== a.bytes) {
    console.error(`FAIL ${a.id} 下载 ${buf.length} B ≠ 清单 ${a.bytes} B（疑似截断，拒绝落盘）`);
    bad += 1;
    continue;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(`${target}.part`, buf);
  renameSync(`${target}.part`, target);
  if (pin && a.sha256 === "PENDING") {
    a.bytes = buf.length;
    a.sha256 = hash;
    pinned += 1;
    console.log(`PIN  ${a.id} 首次落地并写入清单 ${buf.length} B sha=${hash}（源 ${url}）`);
  } else {
    console.log(`GET  ${a.id}@${a.version} ${buf.length} B sha=${hash.slice(0, 12)}…（源 ${url}）`);
  }
}

if (pinned > 0) {
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  console.log(`[viewer-assets] 已把 ${pinned} 条实测哈希写回 ${lockPath.replace(`${repo}/`, "")}`);
}
const planned = (lock.planned ?? []).map((p) => `${p.id}(${p.slice})`).join(" ");
if (planned) console.log(`[viewer-assets] 待落地：${planned}`);
if (bad > 0) {
  console.error(`[viewer-assets] ${bad} 条不合格，构建中止`);
  process.exit(1);
}
console.log(`[viewer-assets] 全部 ${wanted.length} 条就绪（${base.replace(`${repo}/`, "")}）`);
