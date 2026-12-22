import { Hono } from 'hono';
import { installAuth } from '../../server/src/http/auth.js';
import { isAllowedRequest, isAllowedOrigin } from '../../server/src/http/local-request.js';
import { resolveConfig, type Env, type WorkerConfig } from './env.js';

export { AberDO } from './durable-object.js';
export type { Env } from './env.js';

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];
// Everything the Durable Object serves. Anything else is the static web app.
const isDynamic = (path: string) => path === '/mcp' || path === '/healthz' || path.startsWith('/api/') || path.startsWith('/media/');

export function createFront(env: Env, config: WorkerConfig = resolveConfig(env)) {
  const app = new Hono();
  const stub = () => env.ABER.get(env.ABER.idFromName('maggie'));
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    if (!isAllowedRequest(c.req.raw, config.allowedHosts)) return c.json({ error: 'Requests must use an allowed app hostname' }, 403);
    const origin = c.req.header('origin');
    if (origin && !SAFE_METHODS.includes(c.req.method) && !isAllowedOrigin(origin, config.allowedHosts)) return c.json({ error: 'Requests must come from the app' }, 403);
    await next();
  });
  installAuth(app, config.auth, {
    failures: { limited: () => stub().authLimited(Date.now()), record: () => stub().authRecordFailure(Date.now()) },
  });
  app.get('/healthz', c => c.json({ ok: true }));
  app.all('*', c => isDynamic(c.req.path) ? stub().fetch(c.req.raw) : env.ASSETS.fetch(c.req.raw));
  return app;
}

export default {
  fetch(request: Request, env: Env) {
    return createFront(env).fetch(request);
  },
} satisfies ExportedHandler<Env>;
