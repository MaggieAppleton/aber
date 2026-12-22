import { resolveSecurityConfig, type AuthConfig } from '../../server/src/security-config.js';

export interface Env {
  ABER: DurableObjectNamespace<import('./durable-object.js').AberDO>;
  ASSETS: Fetcher;
  MEDIA?: R2Bucket;
  HOST?: string;
  ABER_SESSION_SECRET?: string;
  ABER_LOGIN_TOKEN?: string;
  ABER_CAPTURE_TOKEN?: string;
  ABER_MCP_TOKEN?: string;
  ABER_ALLOWED_HOSTS?: string;
  ABER_INSECURE_COOKIES?: string;
}

export type WorkerConfig = { allowedHosts: string[]; auth: AuthConfig };

// Same rules as the Node server, always failing closed: a Worker is never "local", so auth secrets are required.
// HOST=127.0.0.1 in .dev.vars is how `wrangler dev` opts into non-Secure cookies over http.
export function resolveConfig(env: Env): WorkerConfig {
  const { allowedHosts, auth } = resolveSecurityConfig({ ...env as unknown as Record<string, string | undefined>, HOST: env.HOST || 'workers.dev' });
  if (!auth) throw new Error('Auth secrets are required');
  return { allowedHosts, auth };
}
