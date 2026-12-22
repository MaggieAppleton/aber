import { describeUpload } from '../../../server/src/http/upload-info.js';
import { media, mediaKey, MAX_UPLOAD_BYTES, PIECE_BYTES } from './bucket.js';

export class UploadError extends Error { constructor(readonly status: 400 | 404 | 409 | 413, message: string) { super(message); } }
export const TOO_LARGE = 'A dump can be up to 250 MB';

export interface Stored { id: string; kind: string; path: string; mime: string; bytes: number; sha256: string; title: string }

// DigestStream is a Workers extension that the DOM typings do not know.
const DigestStream = (crypto as unknown as { DigestStream: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 of an object already in R2, read as a stream so it never sits in memory whole. */
export async function hashObject(key: string): Promise<{ bytes: number; sha256: string }> {
  const object = await media().get(key);
  if (!object) throw new UploadError(404, 'Upload not found');
  const digest = new DigestStream('SHA-256');
  await object.body.pipeTo(digest);
  return { bytes: object.size, sha256: hex(await digest.digest) };
}

/**
 * Streams one uploaded file into R2 under its final key, in 16 MB pieces of exactly equal size (R2's rule for
 * multipart uploads), hashing as it goes. Files under one piece take a plain put. Returns undefined for an empty file.
 */
export async function storeStream(chunks: AsyncIterable<Uint8Array>, file: { name: string; type: string }, remaining: () => number): Promise<Stored | undefined> {
  const info = describeUpload(file.name, file.type);
  const key = mediaKey(info.path);
  const bucket = media();
  const options = { httpMetadata: { contentType: info.mime }, customMetadata: { name: file.name.slice(0, 200) } };
  const digest = new DigestStream('SHA-256'); const hashing = digest.getWriter();
  const held: Uint8Array[] = []; let heldBytes = 0, total = 0;
  let upload: R2MultipartUpload | undefined; const done: R2UploadedPart[] = [];
  const take = (size: number) => {
    const out = new Uint8Array(size); let at = 0;
    while (at < size) {
      const first = held[0]!; const use = Math.min(first.length, size - at);
      out.set(first.subarray(0, use), at); at += use;
      if (use === first.length) held.shift(); else held[0] = first.subarray(use);
    }
    heldBytes -= size; return out;
  };
  const sendPiece = async (bytes: Uint8Array) => {
    upload ??= await bucket.createMultipartUpload(key, options);
    done.push(await upload.uploadPart(done.length + 1, bytes));
  };
  try {
    for await (const chunk of chunks) {
      if (!chunk.length) continue;
      total += chunk.length;
      if (total > remaining()) throw new UploadError(413, TOO_LARGE);
      await hashing.write(chunk); held.push(chunk); heldBytes += chunk.length;
      while (heldBytes >= PIECE_BYTES) await sendPiece(take(PIECE_BYTES));
    }
    if (!total) return undefined;
    if (!upload) await bucket.put(key, take(heldBytes), options);
    else { if (heldBytes) await sendPiece(take(heldBytes)); await upload.complete(done); }
    await hashing.close();
    return { id: info.id, kind: info.kind, path: info.path, mime: info.mime, bytes: total, sha256: hex(await digest.digest), title: file.name };
  } catch (error) {
    await upload?.abort().catch(() => {});
    await bucket.delete(key).catch(() => {});
    throw error;
  }
}

export const discard = (files: { path: string }[]) => Promise.all(files.map(file => media().delete(mediaKey(file.path)).catch(() => {})));
export { MAX_UPLOAD_BYTES };
