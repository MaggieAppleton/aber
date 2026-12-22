import { extname } from 'node:path';
import { ulid } from 'ulid';

// What makes a stored upload's identity: shared by the Node server (files on disk) and the Worker (objects in R2).
const extensions: Record<string, string> = {
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/mpeg': '.mp3', 'audio/webm': '.webm',
  'audio/wav': '.wav', 'audio/ogg': '.ogg', 'image/png': '.png', 'image/jpeg': '.jpg',
  'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'image/heif': '.heic', 'application/pdf': '.pdf',
};

export function describeUpload(name: string, type: string, now = new Date()) {
  // Some browsers send no type for HEIC files.
  const named = extname(name).toLowerCase();
  const mime = type && type !== 'application/octet-stream' ? type : named === '.heic' || named === '.heif' ? 'image/heic' : 'application/octet-stream';
  const id = ulid();
  const extension = extensions[mime] || (/^\.[a-zA-Z0-9]{1,8}$/.test(extname(name)) ? extname(name).toLowerCase() : '.bin');
  const folder = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return { id, mime, folder, path: `${folder}/${id}${extension}`, kind: mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : 'file' };
}

/** Chrome cannot show HEIC, so browsers get a JPEG copy; the original file is never touched. */
export const needsDisplayCopy = (mime: string) => /^image\/(heic|heif)$/i.test(mime);
export const displayCopyPath = (path: string) => `${path}.display.jpg`;
export const contentDisposition = (mime: string, id: string) => `${/^image\/(png|jpeg|webp|gif|heic|avif)$/.test(mime) || mime.startsWith('audio/') ? 'inline' : 'attachment'}; filename="${id}"`;

/** The MIME type of image bytes that are headed for a model; Node's ffmpeg always yields JPEG, the Worker may pass others through. */
export function imageMediaType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp';
  return 'image/jpeg';
}
