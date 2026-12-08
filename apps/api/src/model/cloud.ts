/** Provider 是否按云端管理：显式标记优先，其次按非私网主机推断（与审批中心同一口径）。 */
export function providerIsCloud(p: { baseUrl: string; discovered?: unknown }): boolean {
  const snap =
    p.discovered && typeof p.discovered === "object" && !Array.isArray(p.discovered)
      ? (p.discovered as { cloud?: unknown })
      : null;
  if (snap?.cloud === true) return true;
  if (snap?.cloud === false) return false;
  let host = "";
  try {
    host = new URL(p.baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return true;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host === "::1" || host === "host.docker.internal") return false;
  if (/^127\./.test(host) || /^10\./.test(host)) return false;
  if (/^192\.168\./.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (/^169\.254\./.test(host)) return false;
  if (host.endsWith(".local")) return false;
  return true;
}