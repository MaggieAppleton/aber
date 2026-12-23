import { Hono } from 'hono';
import { installAuth } from '../../server/src/http/auth.js';
import { isAllowedRequest, isAllowedOrigin } from '../../server/src/http/local-request.js';
import { installAdmin } from './admin.js';
import { resolveConfig, type Env, type WorkerConfig } from './env.js';

export { AberDO } from './durable-object.js';
export type { Env } from './env.js';

const PUBLISH_CRON = '47 3 * * *';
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
  installAdmin(app, env, stub);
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
  // 03:17 UTC: the daily backup. 03:47 UTC: the public copy (see triggers.crons in wrangler.jsonc). They are separate runs so one failing never stops the other.
  async scheduled(event: ScheduledController, env: Env) {
    const aber = env.ABER.get(env.ABER.idFromName('maggie'));
    if (event.cron === PUBLISH_CRON) {
      const result = await aber.publishNightly();
      if (result.ok) console.log(`Aber public copy: ${result.themes} themes, ${result.theories} theories, ${result.signals} signals, ${result.prototypes} prototypes`);
      else if (!result.skipped) console.error(`Aber public copy NOT updated (the last good copy stays up): ${result.reason}`);
      return;
    }
    if (!env.BACKUPS) { console.error('Aber backup skipped: no BACKUPS bucket is set up'); return; }
    const manifest = await aber.backupNow('scheduled');
    console.log(`Aber backup ${manifest.id}: ${manifest.counts.dumps ?? 0} dumps, ${manifest.mediaFiles} media files, ${manifest.mediaPending} not yet copied`);
  },
} satisfies ExportedHandler<Env>;
