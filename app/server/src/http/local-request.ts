const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];

/** An exact loopback authority (optional port) or an exact configured hostname (no port). */
function allowedAuthority(value: string, protocol: string, allowedHosts: readonly string[]): string | null {
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(value);
  if (loopback) {
    if (loopback[1] && Number(loopback[1]) > 65535) return null;
    return new URL(`${protocol}//${value}`).host.toLowerCase();
  }
  const lower = value.toLowerCase();
  return allowedHosts.includes(lower) ? lower : null;
}

/** Forwarded headers are deliberately never consulted: the allow decision uses Host only. */
export function isAllowedRequest(request: Request, allowedHosts: readonly string[] = []): boolean {
  try {
    const url = new URL(request.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
    const authority = allowedAuthority(url.host, url.protocol, allowedHosts);
    if (!authority) return false;
    // Node derives the URL from Host. Check both for other Request adapters too.
    const host = request.headers.get('host');
    return host === null || allowedAuthority(host, url.protocol, allowedHosts) === authority;
  } catch {
    return false;
  }
}

export function isLocalRequest(request: Request): boolean {
  return isAllowedRequest(request, []);
}

export function isAllowedOrigin(origin: string, allowedHosts: readonly string[] = []): boolean {
  try {
    const url = new URL(origin);
    if (url.username || url.password) return false;
    if (LOOPBACK_HOSTNAMES.includes(url.hostname) && ['http:', 'https:'].includes(url.protocol)) return true;
    return url.protocol === 'https:' && !url.port && allowedHosts.includes(url.hostname);
  } catch {
    return false;
  }
}
