import { createHash } from 'node:crypto';
import { mkdir, writeFile, unlink, stat, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ulid } from 'ulid';
import type { Context } from 'hono';
import type { ToolRegistry } from './capture.js';
import { imageForDisplay } from '../agents/image-input.js';
import { describeUpload, needsDisplayCopy, displayCopyPath } from './upload-info.js';

export { needsDisplayCopy, displayCopyPath };

export async function storeUpload(file: File, dataDir: string) {
  const bytes = Buffer.from(await file.arrayBuffer());
  const { id, mime, folder, path, kind } = describeUpload(file.name, file.type);
  await mkdir(resolve(dataDir, 'media', folder), { recursive: true });
  await writeFile(resolve(dataDir, 'media', path), bytes, { flag: 'wx', mode: 0o600 });
  return { id, kind, path, mime,
    bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), title: file.name };
}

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
