import { useEffect, useState } from "react";

type Release = { url: string; version: string; size: number };

// 与 APP 端同口径：只接受平铺的 .apk 文件名，避免清单被篡改成站外/越界地址。
const APK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.apk$/i;

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function AndroidDownload() {
  const [release, setRelease] = useState<Release | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/releases/android/latest.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        if (!alive || !m || typeof m !== "object") return;
        const apkFile = typeof m.apkFile === "string" ? m.apkFile.trim() : "";
        const version = typeof m.versionName === "string" ? m.versionName.trim() : "";
        if (!APK_NAME.test(apkFile) || !version) return;
        const size = typeof m.size === "number" && Number.isFinite(m.size) && m.size > 0 ? m.size : 0;
        setRelease({ url: `/releases/android/${apkFile}`, version, size });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  if (!release) return null;
  return (
    <p className="android-download">
      安卓 APP：<a href={release.url}>下载 v{release.version}</a>
      {release.size > 0 && <span>（{formatSize(release.size)}，安装后可自动检测升级）</span>}
    </p>
  );
}
