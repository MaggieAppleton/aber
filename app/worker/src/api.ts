import { Hono } from 'hono';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { getWorld, getObject, getDump, listDumps } from '../../server/src/tools/queries.js';
import { selectSignalPage } from '../../server/src/tools/signals-page.js';
import { mcpHandler } from '../../server/src/http/mcp.js';
import { handleError } from '../../server/src/http/errors.js';
import type { ToolRegistry } from '../../server/src/http/capture.js';
import type { EventHub } from './events.js';

const OWNER = { kind: 'person' as const, id: 'maggie' };
const captureInput = z.object({
  text: z.string().optional(), note: z.string().optional(), urls: z.array(z.string().url()).optional(),
  from: z.enum(['shortcut', 'web', 'column']).optional(),
  context: z.array(z.object({ kind: z.string(), id: z.string().optional(), label: z.string(), region: z.string().optional() })).optional(),
}).strict();

/**
 * The data routes, run inside the Durable Object next to the database. The front Worker has already checked
 * the host, origin and credentials, so nothing here authenticates. Same paths and shapes as the Node server.
 */
export function createApi(db: Database, tools: ToolRegistry, hub: EventHub, chat?: (body: unknown) => Promise<Response> | Response) {
  const app = new Hono();
  app.get('/api/dumps', c => c.json(listDumps(db, c.req.query('bin') === '1')));
  app.get('/api/dumps/:id', c => {
    const dump = getDump(db, c.req.param('id'));
    return dump ? c.json(dump) : c.json({ error: 'Dump not found' }, 404);
  });
  app.post('/api/dumps', async c => {
    const key = c.req.header('Idempotency-Key');
    if (key) {
      const old = db.prepare('SELECT id,status FROM dumps WHERE idempotency_key=?').get(key);
      if (old) return c.json(old, 200);
    }
    const type = c.req.header('content-type') || '';
    if (type.startsWith('multipart/form-data')) return c.json({ error: 'Files are not supported on this server yet' }, 501);
    if (!type.startsWith('application/json')) return c.json({ error: 'Use JSON' }, 415);
    let input: z.infer<typeof captureInput>;
    try { input = captureInput.parse(await c.req.json()); } catch (error) {
      if (error instanceof z.ZodError) return c.json({ error: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') }, 400);
      return c.json({ error: 'Invalid JSON' }, 400);
    }
    if (!input.text?.trim() && !input.note?.trim() && !input.urls?.length) return c.json({ error: 'A dump needs text or a link' }, 400);
    const dump = tools.call('captureDump', { ...input, attachments: [], idempotencyKey: key }, OWNER) as { id: string; status: string };
    return c.json({ id: dump.id, status: dump.status || 'received' }, 201);
  });
  app.get('/api/world', c => c.json(getWorld(db, 'maggie', { signalPage: { cursor: c.req.query('cursor'), limit: c.req.query('limit') } })));
  app.get('/api/signals', c => {
    const page = selectSignalPage(db, { cursor: c.req.query('cursor'), limit: c.req.query('limit') });
    return c.json({ signals: page.ids.map(id => getObject(db, 'signal', id)!), signalPage: page.signalPage });
  });
  app.get('/api/objects/:kind/:id', c => {
    const object = getObject(db, c.req.param('kind'), c.req.param('id'));
    return object ? c.json(object) : c.json({ error: 'Object not found' }, 404);
  });
  app.post('/api/tools/:name', async c => {
    if (!(c.req.header('content-type') || '').startsWith('application/json')) return c.json({ error: 'Use JSON' }, 415);
    const result = await tools.call(c.req.param('name'), await c.req.json(), OWNER);
    return c.json(result ?? { ok: true });
  });
  app.get('/api/link-preview', c => {
    const parsed = z.string().url().safeParse(c.req.query('url'));
    if (!parsed.success) return c.json({ error: 'A valid URL is required' }, 400);
    return c.json({ title: new URL(parsed.data).hostname.replace(/^www\./, '') });
  });
  app.post('/api/chat', async c => {
    if (!chat) return c.json({ error: 'Chat is unavailable' }, 503);
    return chat(await c.req.json());
  });
  app.post('/api/media', c => c.json({ error: 'Files are not supported on this server yet' }, 501));
  app.get('/media/:id', c => c.json({ error: 'Media is not available on this server yet' }, 404));
  app.get('/api/events/stream', () => hub.stream());
  app.all('/mcp', mcpHandler(db, tools));
  app.get('/api/*', c => c.json({ error: 'Route not found' }, 404));
  app.onError(handleError);
  return app;
}
