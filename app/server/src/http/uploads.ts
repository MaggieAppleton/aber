import { createHash } from 'node:crypto';
import { mkdir, writeFile, unlink, stat, rename } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { ulid } from 'ulid';
import type { Context } from 'hono';
import type { ToolRegistry } from './capture.js';
import { imageForDisplay } from '../agents/image-input.js';

const extensions: Record<string, string> = {
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/mpeg': '.mp3', 'audio/webm': '.webm',
  'audio/wav': '.wav', 'audio/ogg': '.ogg', 'image/png': '.png', 'image/jpeg': '.jpg',
  'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'image/heif': '.heic', 'application/pdf': '.pdf',
};
export async function storeUpload(file: File, dataDir: string) {
  const bytes = Buffer.from(await file.arrayBuffer());
  // Some browsers send no type for HEIC files.
  const named = extname(file.name).toLowerCase();
  const mime = file.type && file.type !== 'application/octet-stream' ? file.type : named === '.heic' || named === '.heif' ? 'image/heic' : 'application/octet-stream';
  const id = ulid();
  const extension = extensions[mime] || (/^\.[a-zA-Z0-9]{1,8}$/.test(extname(file.name)) ? extname(file.name).toLowerCase() : '.bin');
  const now = new Date();
  const folder = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const path = `${folder}/${id}${extension}`;
  await mkdir(resolve(dataDir, 'media', folder), { recursive: true });
  await writeFile(resolve(dataDir, 'media', path), bytes, { flag: 'wx', mode: 0o600 });
  return { id, kind: mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : 'file', path, mime,
    bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), title: file.name };
}

/** Chrome cannot show HEIC, so browsers get a JPEG copy; the original file is never touched. */
export const needsDisplayCopy = (mime: string) => /^image\/(heic|heif)$/i.test(mime);
export const displayCopyPath = (path: string) => `${path}.display.jpg`;
const pending = new Map<string, Promise<void>>();
export async function ensureDisplayCopy(path: string): Promise<string> {
  const copy = displayCopyPath(path);
  if ((await stat(copy).catch(() => undefined))?.size) return copy;
  let work = pending.get(copy);
  if (!work) {
    work = (async () => {
      const temporary = `${copy}.${ulid()}.tmp`;
      try {
        await writeFile(temporary, await imageForDisplay(path), { mode: 0o600 });
        await rename(temporary, copy);
      } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    })().finally(() => pending.delete(copy));
    pending.set(copy, work);
  }
  await work;
  return copy;
}

export function mediaUploadHandler(tools: ToolRegistry, dataDir: string) {
  return async (c: Context) => {
    if (!(c.req.header('content-type') || '').startsWith('multipart/form-data')) return c.json({ error: 'Use multipart form data' }, 415);
    const file = (await c.req.formData()).get('file');
    if (!file || typeof file === 'string' || !file.size) return c.json({ error: 'A file is required' }, 400);
    const upload = await storeUpload(file, dataDir);
    try {
      const media = await tools.call('storeMedia', upload, { kind: 'person', id: 'maggie' });
      return c.json(media, 201);
    } catch (error) {
      await unlink(resolve(dataDir, 'media', upload.path)).catch(() => {});
      throw error;
    }
  };
}
