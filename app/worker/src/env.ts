import { resolveSecurityConfig, type AuthConfig } from '../../server/src/security-config.js';

export interface Env {
  ABER: DurableObjectNamespace<import('./durable-object.js').AberDO>;
  ASSETS: Fetcher;
  MEDIA?: R2Bucket;
  // Second bucket for scheduled backups (see backup.ts).
  BACKUPS?: R2Bucket;
  // The public copy: the nightly export of what Maggie has chosen to show. The separate aber-public Worker reads it; nothing else is kept here.
  PUBLIC_SITE?: R2Bucket;
  HOST?: string;
  ABER_SESSION_SECRET?: string;
  ABER_LOGIN_TOKEN?: string;
  ABER_CAPTURE_TOKEN?: string;
  ABER_MCP_TOKEN?: string;
  // Only set while moving data in or restoring a backup; without it the /api/admin routes do not exist.
  ABER_ADMIN_TOKEN?: string;
  ABER_ALLOWED_HOSTS?: string;
  ABER_INSECURE_COOKIES?: string;
  ABER_TIMEZONE?: string;
  // Model settings. Read by the shared agent code as process.env, which workerd fills from these.
  AGENT_MODE?: string;
  DAILY_SPEND_CAP_USD?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
  JEV_MODE?: string;
}

export type WorkerConfig = { allowedHosts: string[]; auth: AuthConfig };

// Same rules as the Node server, always failing closed: a Worker is never "local", so auth secrets are required.
// HOST=127.0.0.1 in .dev.vars is how `wrangler dev` opts into non-Secure cookies over http.
export function resolveConfig(env: Env): WorkerConfig {
  const { allowedHosts, auth } = resolveSecurityConfig({ ...env as unknown as Record<string, string | undefined>, HOST: env.HOST || 'workers.dev' });
  if (!auth) throw new Error('Auth secrets are required');
  return { allowedHosts, auth };
}
