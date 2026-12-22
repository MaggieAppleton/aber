import type { Hono } from 'hono';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { describeUpload, needsDisplayCopy, displayCopyPath, contentDisposition } from '../../../server/src/http/upload-info.js';
import { imageForDisplay } from '../../shim/app-image-input.js';
import { media, mediaKey, MAX_UPLOAD_BYTES, PIECE_BYTES } from './bucket.js';
import { hashObject, discard, storeStream, UploadError, TOO_LARGE, type Stored } from './upload.js';
import type { ToolRegistry } from '../../../server/src/http/capture.js';
import { boundaryOf, multipartParts } from './multipart.js';

export interface Kv { get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): boolean; list<T>(options: { prefix: string }): Iterable<[string, T]> }
const STALE_MS = 24 * 3600 * 1000;

interface Staged extends Stored { uploadId: string; key: string; size: number; parts: Record<number, { etag: string; size: number }>; complete: boolean; created: number }
const stagedKey = (id: string) => `upload:${id}`;
const pieceCount = (size: number) => Math.ceil(size / PIECE_BYTES);
const asStored = ({ id, kind, path, mime, bytes, sha256, title }: Staged): Stored => ({ id, kind, path, mime, bytes, sha256, title });

/** Uploads started but never attached to anything (a closed tab, a failed capture) are removed after a day. */
async function sweep(kv: Kv) {
  for (const [name, item] of [...kv.list<Staged>({ prefix: 'upload:' })]) {
    if (Date.now() - item.created < STALE_MS) continue;
    kv.delete(name);
    if (item.complete) await media().delete(item.key).catch(() => {});
    else await media().resumeMultipartUpload(item.key, item.uploadId).abort().catch(() => {});
  }
}

/** Turns uploads staged through /api/uploads into attachments. The client names them; it never supplies paths. */
export function claim(kv: Kv, ids: string[]): Stored[] {
  const files = ids.map(id => {
    const item = kv.get<Staged>(stagedKey(id));
    if (!item) throw new UploadError(404, 'Upload not found; it may have expired. Add the file again');
    if (!item.complete) throw new UploadError(409, 'An upload was not finished');
    return asStored(item);
  });
  if (new Set(files.map(file => file.id)).size !== files.length) throw new UploadError(400, 'The same upload was attached twice');
  return files;
}
export const release = (kv: Kv, ids: string[]) => ids.forEach(id => kv.delete(stagedKey(id)));

export function installMedia(app: Hono, db: Database, kv: Kv, tools: ToolRegistry) {
  const fail = (error: unknown) => {
    if (error instanceof UploadError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  };

  app.post('/api/uploads', async c => {
    const body = z.object({ name: z.string().min(1).max(255), type: z.string().max(255).default(''), size: z.number().int().min(1) }).safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: 'An upload needs a name, a type and a size' }, 400);
    if (body.data.size > MAX_UPLOAD_BYTES) return c.json({ error: TOO_LARGE }, 413);
    await sweep(kv);
    const info = describeUpload(body.data.name, body.data.type);
    const key = mediaKey(info.path);
    const upload = await media().createMultipartUpload(key, { httpMetadata: { contentType: info.mime }, customMetadata: { name: body.data.name.slice(0, 200) } });
    kv.put(stagedKey(info.id), { id: info.id, kind: info.kind, path: info.path, mime: info.mime, bytes: 0, sha256: '', title: body.data.name, uploadId: upload.uploadId, key, size: body.data.size, parts: {}, complete: false, created: Date.now() } satisfies Staged);
    return c.json({ id: info.id, pieceBytes: PIECE_BYTES, pieces: pieceCount(body.data.size) }, 201);
  });

  app.put('/api/uploads/:id/parts/:n', async c => {
    const item = kv.get<Staged>(stagedKey(c.req.param('id')));
    if (!item || item.complete) return c.json({ error: 'Upload not found' }, 404);
    const n = Number(c.req.param('n')), pieces = pieceCount(item.size);
    if (!Number.isInteger(n) || n < 1 || n > pieces) return c.json({ error: 'No such piece' }, 400);
    const expected = n < pieces ? PIECE_BYTES : item.size - (pieces - 1) * PIECE_BYTES;
    const declared = Number(c.req.header('content-length'));
    if (declared && declared !== expected) return c.json({ error: `Piece ${n} must be ${expected} bytes` }, 400);
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength !== expected) return c.json({ error: `Piece ${n} must be ${expected} bytes` }, 400);
    const part = await media().resumeMultipartUpload(item.key, item.uploadId).uploadPart(n, bytes);
    const latest = kv.get<Staged>(stagedKey(item.id));
    if (!latest || latest.complete) return c.json({ error: 'Upload not found' }, 404);
    kv.put(stagedKey(item.id), { ...latest, parts: { ...latest.parts, [n]: { etag: part.etag, size: expected } } });
    return c.json({ piece: n, bytes: expected });
  });

  app.post('/api/uploads/:id/complete', async c => {
    const item = kv.get<Staged>(stagedKey(c.req.param('id')));
    if (!item) return c.json({ error: 'Upload not found' }, 404);
    if (item.complete) return c.json(asStored(item));
    const pieces = pieceCount(item.size);
    const listed = Array.from({ length: pieces }, (_, i) => ({ partNumber: i + 1, etag: item.parts[i + 1]?.etag }));
    if (listed.some(part => !part.etag)) return c.json({ error: 'Some pieces were not uploaded' }, 400);
    try {
      await media().resumeMultipartUpload(item.key, item.uploadId).complete(listed as R2UploadedPart[]);
      const { bytes, sha256 } = await hashObject(item.key);
      if (bytes !== item.size) { await media().delete(item.key); kv.delete(stagedKey(item.id)); return c.json({ error: 'The upload ended up a different size than announced' }, 400); }
      const done: Staged = { ...item, bytes, sha256, complete: true };
      kv.put(stagedKey(item.id), done);
      return c.json(asStored(done));
    } catch (error) { return fail(error); }
  });

  app.delete('/api/uploads/:id', async c => {
    const item = kv.get<Staged>(stagedKey(c.req.param('id')));
    if (item) {
      kv.delete(stagedKey(item.id));
      if (item.complete) await media().delete(item.key).catch(() => {});
      else await media().resumeMultipartUpload(item.key, item.uploadId).abort().catch(() => {});
    }
    return c.body(null, 204);
  });

  app.post('/api/media', async c => {
    const type = c.req.header('content-type') || '';
    let upload: Stored | undefined; let staged = false;
    try {
      if (type.startsWith('application/json')) {
        const input = z.object({ upload: z.string().min(1) }).safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return c.json({ error: 'A file is required' }, 400);
        [upload] = claim(kv, [input.data.upload]); staged = true;
      } else if (type.startsWith('multipart/form-data')) {
        const files = await readMultipart(c.req.raw);
        upload = files.files[0];
        if (!upload) return c.json({ error: 'A file is required' }, 400);
        await discard(files.files.slice(1));
      } else return c.json({ error: 'Use multipart form data' }, 415);
      try {
        const row = await tools.call('storeMedia', upload, { kind: 'person', id: 'maggie' });
        if (staged) release(kv, [upload!.id]);
        return c.json(row, 201);
      } catch (error) { await discard([upload!]); if (staged) release(kv, [upload!.id]); throw error; }
    } catch (error) { return fail(error); }
  });

  app.get('/media/:id', async c => {
    const row = db.prepare('SELECT path,mime FROM media WHERE id=?').get(c.req.param('id')) as { path: string; mime: string } | undefined;
    if (!row) return c.json({ error: 'Media not found' }, 404);
    let key = mediaKey(row.path), mime = row.mime;
    if (needsDisplayCopy(mime) && c.req.query('original') === undefined) {
      try { key = await ensureDisplayCopy(row.path); mime = 'image/jpeg'; }
      catch (error) { console.error('Could not make a display copy:', error instanceof Error ? error.message : error); }
    }
    const head = await media().head(key);
    if (!head) return c.json({ error: 'Media file not found' }, 404);
    const size = head.size;
    const headers: Record<string, string> = {
      'Content-Type': mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'Accept-Ranges': 'bytes',
      'Content-Disposition': contentDisposition(mime, c.req.param('id')),
    };
    const range = c.req.header('range');
    if (!range) {
      const whole = await media().get(key);
      if (!whole) return c.json({ error: 'Media file not found' }, 404);
      return new Response(whole.body, { headers: { ...headers, 'Content-Length': String(size) } });
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = match?.[1] ? Number(match[1]) : 0;
    let end = match?.[2] ? Number(match[2]) : size - 1;
    if (match && !match[1] && match[2]) { start = Math.max(0, size - end); end = size - 1; }
    end = Math.min(end, size - 1);
    if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' } });
    }
    const part = await media().get(key, { range: { offset: start, length: end - start + 1 } });
    if (!part) return c.json({ error: 'Media file not found' }, 404);
    return new Response(part.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  });
}

const pending = new Map<string, Promise<void>>();
/** The browser-friendly JPEG of a HEIC original, made on first view and kept beside it in R2. */
async function ensureDisplayCopy(path: string): Promise<string> {
  const key = mediaKey(displayCopyPath(path));
  if (await media().head(key)) return key;
  let work = pending.get(key);
  if (!work) {
    work = (async () => {
      const jpeg = await imageForDisplay(`/r2/${mediaKey(path)}`);
      await media().put(key, jpeg, { httpMetadata: { contentType: 'image/jpeg' } });
    })().finally(() => pending.delete(key));
    pending.set(key, work);
  }
  await work;
  return key;
}

export interface MultipartDump { fields: Map<string, string[]>; files: Stored[] }
/** Reads a multipart body (the Shortcut and curl path), storing each non-empty file in R2 as it arrives. Files are removed again if anything fails. */
export async function readMultipart(request: Request): Promise<MultipartDump> {
  const boundary = boundaryOf(request.headers.get('content-type') || '');
  if (!boundary || !request.body) throw new UploadError(400, 'Invalid multipart body');
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) throw new UploadError(413, TOO_LARGE);
  const fields = new Map<string, string[]>(); const files: Stored[] = [];
  let used = 0;
  const counted = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
    used += chunk.length;
    if (used > MAX_UPLOAD_BYTES + 1024 * 1024) throw new UploadError(413, TOO_LARGE);
    controller.enqueue(chunk);
  } }));
  try {
    for await (const part of multipartParts(counted, boundary)) {
      if (part.filename === undefined) {
        let text = ''; const decoder = new TextDecoder();
        for await (const chunk of part.body) { text += decoder.decode(chunk, { stream: true }); if (text.length > 1_000_000) throw new UploadError(413, 'A text field is too large'); }
        fields.set(part.name, [...(fields.get(part.name) ?? []), text]);
        continue;
      }
      const stored = await storeStream(part.body, { name: part.filename, type: part.type }, () => MAX_UPLOAD_BYTES - files.reduce((n, f) => n + f.bytes, 0));
      if (stored) files.push(stored);
    }
  } catch (error) {
    await discard(files);
    if (error instanceof UploadError) throw error;
    if (error instanceof Error && /Invalid multipart/.test(error.message)) throw new UploadError(400, error.message);
    throw error;
  }
  return { fields, files };
}
