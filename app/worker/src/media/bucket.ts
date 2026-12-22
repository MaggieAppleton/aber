// The R2 bucket the Node-shaped job code reaches through the `fs` and image shims. One Durable Object runs per
// deployment, and its constructor binds the bucket before any job can run.
let bucket: R2Bucket | undefined;
export const bindMedia = (value: R2Bucket | undefined) => { bucket = value; };
export function media(): R2Bucket {
  if (!bucket) throw new Error('Media storage is not configured (no MEDIA bucket)');
  return bucket;
}

// The shared Node code builds file paths as resolve(config.dataDir, 'media', path), and the Worker's dataDir is '/r2',
// so a virtual path maps straight to the R2 key `media/<path>`.
export const keyOf = (path: string) => path.replace(/^\/r2\//, '');
export const mediaKey = (path: string) => `media/${path}`;
export const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
export const PIECE_BYTES = 16 * 1024 * 1024;

/** Reads `length` bytes at `offset`; used by the audio cutter, which walks big files in small ranges. */
export const rangeReader = (key: string) => async (offset: number, length: number): Promise<Uint8Array> => {
  if (length <= 0) return new Uint8Array(0);
  const object = await media().get(key, { range: { offset, length } });
  if (!object) throw new Error('Media file not found');
  return new Uint8Array(await object.arrayBuffer());
};
