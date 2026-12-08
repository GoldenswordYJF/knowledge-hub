// 发布安卓安装包到 KH 静态托管目录 releases/android/：
// 复制 APK、算 sha256/size、写 latest.json（APP 拉取它判断升级）。
// 用法：node tools/publish-android-apk.mjs --apk <path> --version-code 2 --version-name 1.1.0 [--notes "..."]

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const releasesDir = resolve(fileURLToPath(new URL("../releases/android", import.meta.url)));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] != null) return process.argv[i + 1];
  return fallback;
}

const apk = arg("apk");
const versionCode = Number(arg("version-code", "0"));
const versionName = (arg("version-name", "") ?? "").trim();
const notes = (arg("notes", "") ?? "").trim();

if (!apk) {
  console.error("缺少 --apk <apk 路径>");
  process.exit(1);
}
if (!Number.isInteger(versionCode) || versionCode <= 0) {
  console.error("--version-code 必须是正整数");
  process.exit(1);
}
if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/.test(versionName)) {
  console.error("--version-name 只允许字母数字与 ._-（≤40 字符）");
  process.exit(1);
}
if (basename(apk).match(/[^\w.-]/)) {
  console.error("APK 文件名含有不安全字符");
  process.exit(1);
}

const src = resolve(apk);
const size = statSync(src).size;
if (size <= 0) {
  console.error("APK 为空");
  process.exit(1);
}
const sha256 = createHash("sha256").update(readFileSync(src)).digest("hex");

mkdirSync(releasesDir, { recursive: true });
const targetName = `kh-android-${versionName}.apk`;
copyFileSync(src, join(releasesDir, targetName));

const manifest = {
  versionCode,
  versionName,
  apkFile: targetName,
  sha256,
  size,
  notes,
  publishedAt: new Date().toISOString(),
};
writeFileSync(join(releasesDir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`[publish] ${targetName}  ${size} bytes  sha256=${sha256}`);
console.log(`[publish] http://<KH 主机>:5173/releases/android/${targetName}`);
