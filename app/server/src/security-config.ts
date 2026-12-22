export type AuthConfig = { sessionSecret: string; loginToken: string; captureToken: string; mcpToken: string; insecureCookies: boolean };
export type SecurityConfig = { host: string; allowedHosts: string[]; auth: AuthConfig | null };

const MIN_SECRET_LENGTH = 32;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function parseAllowedHosts(raw: string | undefined): string[] {
  const hosts = (raw || '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
  for (const host of hosts) {
    if (!HOSTNAME.test(host)) throw new Error('ABER_ALLOWED_HOSTS must be a comma-separated list of bare hostnames (no scheme, port, path or wildcard)');
  }
  return [...new Set(hosts)];
}

/** Resolves host and auth settings, failing closed. Messages name variables, never values. */
export function resolveSecurityConfig(env: Record<string, string | undefined>): SecurityConfig {
  const host = (env.HOST || '').trim() || '127.0.0.1';
  const allowedHosts = parseAllowedHosts(env.ABER_ALLOWED_HOSTS);
  const names = ['ABER_SESSION_SECRET', 'ABER_LOGIN_TOKEN', 'ABER_CAPTURE_TOKEN', 'ABER_MCP_TOKEN'] as const;
  const loopback = isLoopbackHost(host);
  const anySecret = names.some(name => (env[name] || '') !== '');
  if (loopback && !anySecret) return { host, allowedHosts, auth: null };
  for (const name of names) {
    const value = env[name] || '';
    if (!value) throw new Error(`${name} is required${loopback ? ' once any auth secret is set' : ` when HOST is not a loopback address`}`);
    if (value.length < MIN_SECRET_LENGTH) throw new Error(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (!loopback && allowedHosts.length === 0) throw new Error('ABER_ALLOWED_HOSTS is required when HOST is not a loopback address');
  const [sessionSecret, loginToken, captureToken, mcpToken] = names.map(name => env[name]!);
  if (new Set([sessionSecret, loginToken, captureToken, mcpToken]).size !== names.length) throw new Error('ABER_SESSION_SECRET, ABER_LOGIN_TOKEN, ABER_CAPTURE_TOKEN and ABER_MCP_TOKEN must all be different');
  return { host, allowedHosts, auth: { sessionSecret, loginToken, captureToken, mcpToken, insecureCookies: loopback && env.ABER_INSECURE_COOKIES === '1' } };
}
