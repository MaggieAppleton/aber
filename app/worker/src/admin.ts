import { createHash, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { Env } from './env.js';
import type { AberDO } from './durable-object.js';

const MIN_TOKEN = 32;
const MEDIA_PATH = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const equal = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * Admin routes for moving data in and out and for backups. They sit in front of the session check and answer only
 * to ABER_ADMIN_TOKEN, a secret that exists only while it is needed. Without it they do not exist (404), and a
 * logged-in browser session cannot reach them either.
 */
export function installAdmin(app: Hono, env: Env, stub: () => DurableObjectStub<AberDO>) {
  app.use('/api/admin/*', async (c, next) => {
    const token = env.ABER_ADMIN_TOKEN;
    if (!token || token.length < MIN_TOKEN) return c.json({ error: 'Route not found' }, 404);
    const bearer = /^Bearer (.+)$/i.exec(c.req.header('authorization') || '');
    if (!bearer || !equal(bearer[1]!, token)) return c.json({ error: 'Admin token required' }, 401);
    c.header('Cache-Control', 'no-store');
    return next();
  });
  app.get('/api/admin/manifest', async c => c.json(await stub().adminManifest()));
  // Without a query the whole database comes back at once, which only fits while it is small. ?index=1 lists the tables and
  // ?table=<name>&after=<rowid> pages through one, each answer well under the Durable Object's 32 MiB limit.
  app.get('/api/admin/export', async c => {
    if (c.req.query('index')) return c.json(await stub().adminExportIndex());
    const table = c.req.query('table');
    if (table) {
      const after = Number(c.req.query('after') || 0);
      if (!Number.isSafeInteger(after) || after < 0) return c.json({ error: 'after must be a row number' }, 400);
      try { return c.json(await stub().adminExportPage(table, after, Math.min(Number(c.req.query('max')) || 8 * 1024 * 1024, 8 * 1024 * 1024))); } catch { return c.json({ error: 'Unknown table' }, 404); }
    }
    return c.json(await stub().adminExport());
  });
  app.post('/api/admin/import', async c => {
    let body: { tables?: Record<string, Record<string, unknown>[]> };
    try { body = await c.req.json(); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
    if (!body.tables || typeof body.tables !== 'object') return c.json({ error: 'tables are required' }, 400);
    try { return c.json(await stub().adminImport(body.tables, c.req.query('replace') === '1')); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Import failed' }, 409); }
  });
  const pathOf = (value: string | undefined) => value && MEDIA_PATH.test(value) && !value.includes('..') && !value.includes('//') ? `media/${value}` : undefined;
  app.put('/api/admin/media', async c => {
    const key = pathOf(c.req.query('path'));
    const sha256 = c.req.query('sha256') || '';
    if (!env.MEDIA) return c.json({ error: 'No MEDIA bucket' }, 503);
    if (!key || !/^[0-9a-f]{64}$/.test(sha256)) return c.json({ error: 'path and sha256 are required' }, 400);
    try {
      await env.MEDIA.put(key, c.req.raw.body ?? new Uint8Array(), { sha256, httpMetadata: { contentType: c.req.query('type') || 'application/octet-stream' } });
    } catch { return c.json({ error: 'The file did not match its checksum, or was not whole' }, 400); }
    return c.json({ ok: true });
  });
  app.get('/api/admin/media', async c => {
    const key = pathOf(c.req.query('path'));
    const object = key && env.MEDIA ? await env.MEDIA.get(key) : null;
    return object ? new Response(object.body, { headers: { 'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Content-Length': String(object.size) } }) : c.json({ error: 'Not found' }, 404);
  });
  app.get('/api/admin/publish', async c => c.json(await stub().publishStatus()));
  app.post('/api/admin/publish', async c => { const result = await stub().publishSwitch(true); return c.json(result, result.ok ? 200 : 409); });
  app.delete('/api/admin/publish', async c => c.json(await stub().publishSwitch(false)));
  app.get('/api/admin/backups', async c => c.json(await stub().backupList()));
  app.post('/api/admin/backups', async c => c.json(await stub().backupNow('manual'), 201));
  app.post('/api/admin/restore', async c => {
    const id = (await c.req.json().catch(() => ({})) as { id?: string }).id;
    if (!id) return c.json({ error: 'id is required' }, 400);
    try { return c.json(await stub().restore(id)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Restore failed' }, 409); }
  });
}
