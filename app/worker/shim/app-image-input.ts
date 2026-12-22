// Worker version of server/src/agents/image-input.ts. The Node one shells out to ffmpeg; this decodes HEIC with
// WebAssembly and hands other formats to the model as they are. Same exports, same JPEG-in-1600px contract for HEIC.
import { heicToJpeg } from '../src/media/heic.js';
import { media, keyOf } from '../src/media/bucket.js';

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif', 'avif']);
const isHeif = (b: Uint8Array) => b.length > 12 && String.fromCharCode(b[4]!, b[5]!, b[6]!, b[7]!) === 'ftyp' && HEIF_BRANDS.has(String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!));
const isModelFormat = (b: Uint8Array) => (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b[1] === 0x50) || (b[0] === 0x47 && b[1] === 0x49) || (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57);
// A 48 MP iPhone HEIC is 8-20 MB. The file is held twice (here and inside the decoder), so this bounds memory before the decoder sees the bytes.
const MAX_HEIF_BYTES = 32_000_000;

async function bytesOf(path: string): Promise<{ key: string; bytes: Uint8Array }> {
  const key = keyOf(path);
  const object = await media().get(key);
  if (!object) throw new Error('Media file not found');
  return { key, bytes: new Uint8Array(await object.arrayBuffer()) };
}

function convert(bytes: Uint8Array, maxEdge: number, quality: number): Uint8Array {
  if (bytes.length > MAX_HEIF_BYTES) throw new Error(`HEIC files above ${MAX_HEIF_BYTES / 1e6} MB cannot be converted here`);
  return heicToJpeg(bytes, maxEdge, quality).jpeg;
}

/** Bound vision dimensions as well as bytes, including HEIC uploads. The converted copy is kept so the second model call reuses it. */
export async function imageForModel(path: string, _options: object = {}): Promise<Uint8Array> {
  try {
    const { key, bytes } = await bytesOf(path);
    if (!isHeif(bytes)) {
      if (isModelFormat(bytes)) return bytes;
      throw new Error('this image format is not supported by the models here (use JPEG, PNG, WebP, GIF or HEIC)');
    }
    const cached = await media().get(`${key}.model.jpg`);
    if (cached) return new Uint8Array(await cached.arrayBuffer());
    const jpeg = convert(bytes, 1600, 85);
    await media().put(`${key}.model.jpg`, jpeg, { httpMetadata: { contentType: 'image/jpeg' } });
    return jpeg;
  } catch (error) { throw new Error(`Could not prepare image for the model: ${error instanceof Error ? error.message : error}`); }
}

/** A JPEG a browser can show for formats it cannot (HEIC), at up to 2560 px. */
export async function imageForDisplay(path: string, _options: object = {}): Promise<Uint8Array> {
  try { return convert((await bytesOf(path)).bytes, 2560, 90); }
  catch (error) { throw new Error(`Could not prepare image for display: ${error instanceof Error ? error.message : error}`); }
}
