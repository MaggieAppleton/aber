// Stand-in for node:fs/promises in the bundled Worker, for the few calls the shared job code makes on media files.
import { media, keyOf } from '../src/media/bucket.js';

export async function stat(path: string) {
  const head = await media().head(keyOf(path));
  if (!head) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return { size: head.size };
}

// Removing a file's display copy also removes the model-sized copy made beside it (see shim/app-image-input.ts).
export async function rm(path: string, _options?: unknown) {
  const key = keyOf(path);
  await media().delete(key.endsWith('.display.jpg') ? [key, key.replace(/\.display\.jpg$/, '.model.jpg')] : key);
}
