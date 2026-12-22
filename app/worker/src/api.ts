import { Hono } from 'hono';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { bodyLimit } from 'hono/body-limit';
import { withOriginals, listPrivacyReviews } from '../../server/src/tools/privacy.js';
import { listImageReviews } from '../../server/src/tools/image-privacy.js';
import { fetchArticle } from '../../server/src/agents/fetch-article.js';
import { getWorld, getObject, getDump, listDumps } from '../../server/src/tools/queries.js';
import { selectSignalPage } from '../../server/src/tools/signals-page.js';
import { mcpHandler } from '../../server/src/http/mcp.js';
import { handleError } from '../../server/src/http/errors.js';
import type { ToolRegistry } from '../../server/src/http/capture.js';
import type { EventHub } from './events.js';
import { installMedia, claim, release, readMultipart, type Kv } from './media/routes.js';
import { discard, UploadError, type Stored } from './media/upload.js';

const OWNER = { kind: 'person' as const, id: 'maggie' };
const captureInput = z.object({
  text: z.string().optional(), note: z.string().optional(), urls: z.array(z.string().url()).optional(),
  from: z.enum(['shortcut', 'web', 'column']).optional(),
  context: z.array(z.object({ kind: z.string(), id: z.string().optional(), label: z.string(), region: z.string().optional() })).optional(),
  // Files staged through /api/uploads, by id.
  uploads: z.array(z.string()).optional(),
}).strict();

/**
 * The data routes, run inside the Durable Object next to the database. The front Worker has already checked
 * the host, origin and credentials, so nothing here authenticates. Same paths and shapes as the Node server.
 */
export function createApi(db: Database, tools: ToolRegistry, hub: EventHub, kv: Kv, chat?: (body: unknown) => Promise<Response> | Response) {
  const app = new Hono();
  app.get('/api/dumps', c => c.json(withOriginals(db, listDumps(db, c.req.query('bin') === '1'))));
  app.get('/api/dumps/:id', c => {
    const dump = getDump(db, c.req.param('id'));
    return dump ? c.json(withOriginals(db, [dump])[0]) : c.json({ error: 'Dump not found' }, 404);
  });
  app.post('/api/dumps', async c => {
    const key = c.req.header('Idempotency-Key');
    if (key) {
      const old = db.prepare('SELECT id,status FROM dumps WHERE idempotency_key=?').get(key);
      if (old) return c.json(old, 200);
    }
    const type = c.req.header('content-type') || '';
    let attachments: Stored[] = []; const staged: string[] = [];
    try {
      let raw: Record<string, unknown>;
      if (type.startsWith('multipart/form-data')) {
        const form = await readMultipart(c.req.raw);
        attachments = form.files; raw = {};
        for (const name of ['text', 'note', 'from']) { const value = form.fields.get(name)?.[0]; if (value !== undefined) raw[name] = value; }
        const parseField = (name: string) => {
          const value = form.fields.get(name)?.[0];
          if (!value) return undefined;
          try { return JSON.parse(value); } catch { throw new Error(`Invalid ${name}`); }
        };
        raw.context = parseField('context');
        const urls = form.fields.get('url') ?? [];
        raw.urls = parseField('urls') ?? (urls.length ? urls : undefined);
      } else if (type.startsWith('application/json')) raw = await c.req.json();
      else return c.json({ error: 'Use JSON or multipart form data' }, 415);
      const { uploads, ...input } = captureInput.parse(raw);
      if (uploads?.length) { attachments = claim(kv, uploads); staged.push(...uploads); }
      if (!input.text?.trim() && !input.note?.trim() && !input.urls?.length && !attachments.length) throw new Error('A dump needs text, a link or a file');
      const dump = await tools.call('captureDump', { ...input, attachments, idempotencyKey: key }, OWNER) as { id: string; status: string };
      release(kv, staged);
      // A concurrent request may already have won this idempotency key.
      for (const attachment of attachments) if (!db.prepare('SELECT 1 FROM media WHERE path=?').get(attachment.path)) await discard([attachment]);
      return c.json({ id: dump.id, status: dump.status || 'received' }, 201);
    } catch (error) {
      // Files that arrived with this request are removed; staged ones stay so the client can retry the capture.
      await discard(attachments.filter(file => !staged.includes(file.id)));
      if (error instanceof UploadError) return c.json({ error: error.message }, error.status);
      if (error instanceof z.ZodError) return c.json({ error: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') }, 400);
      if (error instanceof SyntaxError) return c.json({ error: 'Invalid JSON' }, 400);
      throw error;
    }
  });
  app.get('/api/world', c => c.json({ ...getWorld(db, 'maggie', { signalPage: { cursor: c.req.query('cursor'), limit: c.req.query('limit') } }), privacy: listPrivacyReviews(db), imagePrivacy: listImageReviews(db) }));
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
  const previews = new Map<string, { title: string; at: number }>();
  app.get('/api/link-preview', async c => {
    const parsed = z.string().url().safeParse(c.req.query('url'));
    if (!parsed.success) return c.json({ error: 'A valid URL is required' }, 400);
    const cached = previews.get(parsed.data);
    if (cached && Date.now() - cached.at < 600000) return c.json({ title: cached.title });
    const article = await fetchArticle(parsed.data);
    const title = article?.title || new URL(parsed.data).hostname.replace(/^www\./, '');
    if (previews.size >= 100) previews.delete(previews.keys().next().value!);
    previews.set(parsed.data, { title, at: Date.now() });
    return c.json({ title });
  });
  app.post('/api/chat', async c => {
    if (!chat) return c.json({ error: 'Chat is unavailable' }, 503);
    return chat(await c.req.json());
  });
  installMedia(app, db, kv, tools);
  app.get('/api/events/stream', () => hub.stream());
  app.use('/mcp', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: 'Request too large' }, 413) }));
  app.all('/mcp', mcpHandler(db, tools));
  app.get('/api/*', c => c.json({ error: 'Route not found' }, 404));
  app.onError(handleError);
  return app;
}
