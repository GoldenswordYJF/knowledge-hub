import { useMemo, useState } from "react";
import { api, ApiError } from "../api";
import { CloseIcon } from "./Icons";

export type CrawlRejection = { url: string; code: string; message: string };

export function crawlHosts(urls: string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
      if (host) hosts.add(host);
    } catch {
      /* 非法链接由抓取端点给出拒绝原因 */
    }
  }
  return [...hosts];
}

export async function addCrawlWhitelist(hosts: string[]): Promise<void> {
  await api("/admin/settings/crawl-whitelist", { method: "POST", body: { hosts } });
}

export function crawlErrorMessage(err: unknown): string {
  return err instanceof ApiError ? `${err.code}：${err.message}` : err instanceof Error ? err.message : String(err);
}

export function CrawlWhitelistDialog({
  urls,
  canManage,
  onCancel,
  onConfirmed,
}: {
  urls: string[];
  canManage: boolean;
  onCancel: () => void;
  onConfirmed: () => Promise<void>;
}) {
  const hosts = useMemo(() => crawlHosts(urls), [urls]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = async () => {
    if (!canManage || !hosts.length || busy) return;
    setBusy(true);
    setError("");
    try {
      await addCrawlWhitelist(hosts);
      await onConfirmed();
    } catch (err) {
      setError(crawlErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-mask"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="modal crawl-whitelist-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="加入抓取白名单"
        aria-busy={busy}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !busy) onCancel();
        }}
      >
        <div className="modal-head">
          <h3>加入抓取白名单？</h3>
          <button className="btn btn-ghost btn-sm icon-btn" onClick={onCancel} disabled={busy} aria-label="关闭">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="crawl-whitelist-body">
          <p>以下域名不在抓取白名单中。加入后将自动重试原链接。</p>
          <ul className="crawl-whitelist-hosts" aria-label="待添加域名">
            {hosts.map((host) => <li key={host}><code>{host}</code></li>)}
          </ul>
          {!hosts.length && <p className="error">无法从链接中识别有效的 http/https 域名。</p>}
          {canManage ? (
            <p className="hint">加入白名单不会绕过私网地址与 DNS 安全检查；该设置会立即对当前系统生效。</p>
          ) : (
            <p className="error">仅系统管理员可以修改抓取白名单，请联系系统管理员添加以上域名。</p>
          )}
          {error && <p className="error" role="alert">{error}</p>}
        </div>
        <div className="form-actions">
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy} autoFocus>
            取消
          </button>
          <button className="btn btn-primary" onClick={() => void confirm()} disabled={!canManage || !hosts.length || busy}>
            {busy ? "加入并重试…" : "加入并重试"}
          </button>
        </div>
      </div>
    </div>
  );
}
