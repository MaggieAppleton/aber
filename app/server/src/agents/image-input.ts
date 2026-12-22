import { open } from 'node:fs/promises';
import { runMediaProcess, type MediaProcessOptions } from './media-process.js';

type ImageOptions = Pick<MediaProcessOptions, 'signal' | 'timeoutMs' | 'maxOutputBytes'>;

const MAX_GRID_PIXELS = 64_000_000;
const MAX_GRID_TILES = 400;

interface TileGrid { tiles: { stream: number; x: number; y: number }[]; width: number; height: number; offsetX: number; offsetY: number; rotation: number }

const integer = (value: unknown, minimum: number, maximum: number): number => {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) throw new Error('Image tile grid is malformed or too large');
  return value as number;
};

/**
 * HEIC photos from phones are grids of tiles. FFmpeg exposes each tile as its own stream and
 * leaves the stitching and the rotation (HEIF irot) to the caller, so decoding the first video
 * stream returns one 512 px tile. Returns undefined for single-image files.
 */
async function tileGrid(path: string, options: ImageOptions): Promise<TileGrid | undefined> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(12);
    await file.read(header, 0, 12, 0);
    if (header.toString('ascii', 4, 8) !== 'ftyp') return undefined;
  } finally { await file.close(); }
  const probe = await runMediaProcess('ffprobe', path, 'image', ['-show_stream_groups', '-of', 'json'], options);
  const groups = (JSON.parse(probe.stdout.toString()).stream_groups ?? []).filter((group: { type?: string }) => group.type === 'Tile Grid');
  // The default group is the photo; other grids are auxiliary (for example a gain map).
  const group = groups.find((item: { disposition?: { default?: number } }) => item.disposition?.default === 1) ?? groups[0];
  const component = group?.components?.[0];
  if (!component) return undefined;
  const width = integer(component.width, 1, MAX_GRID_PIXELS); const height = integer(component.height, 1, MAX_GRID_PIXELS);
  if (width * height > MAX_GRID_PIXELS) throw new Error('Image exceeds the 64 megapixel limit');
  const tiles = (component.subcomponents ?? []).map((tile: Record<string, unknown>) => ({
    stream: integer(tile.stream_index, 0, 511), x: integer(tile.tile_horizontal_offset, 0, 65_535), y: integer(tile.tile_vertical_offset, 0, 65_535),
  }));
  if (!tiles.length || tiles.length > MAX_GRID_TILES) throw new Error('Image tile grid is malformed or too large');
  // Tile frames carry no orientation, so read the grid's rotation from FFmpeg's stream dump.
  const dump = (await runMediaProcess('ffprobe', path, 'image', [], { ...options, logLevel: 'info' })).stderr.toString();
  const block = dump.split(/\n(?=\s*Stream (?:group )?#)/).find(part => /^\s*Stream group #0:\d+.*\(default\)/.test(part));
  const rotation = Number(/displaymatrix: rotation of (-?[\d.]+) degrees/.exec(block ?? '')?.[1] ?? 0);
  return { tiles, width, height, offsetX: integer(component.horizontal_offset ?? 0, 0, 65_535), offsetY: integer(component.vertical_offset ?? 0, 0, 65_535), rotation: Number.isFinite(rotation) ? rotation : 0 };
}

/** FFmpeg's rotation is counter-clockwise degrees. */
function rotationFilter(degrees: number): string {
  const turns = (((Math.round(degrees / 90) % 4) + 4) % 4);
  return ['', ',transpose=2', ',hflip,vflip', ',transpose=1'][turns]!;
}

/** Decode the whole, upright photo as a JPEG that fits within maxEdge pixels. */
async function renderImage(path: string, maxEdge: number, quality: string[], options: ImageOptions): Promise<Buffer> {
  const fit = `scale=w=min(${maxEdge}\\,iw):h=min(${maxEdge}\\,ih):force_original_aspect_ratio=decrease`;
  const grid = await tileGrid(path, options);
  const input = grid
    ? ['-filter_complex', `${grid.tiles.map(tile => `[0:${tile.stream}]`).join('')}xstack=inputs=${grid.tiles.length}:layout=${grid.tiles.map(tile => `${tile.x}_${tile.y}`).join('|')},crop=${grid.width}:${grid.height}:${grid.offsetX}:${grid.offsetY}${rotationFilter(grid.rotation)},${fit}[photo]`, '-map', '[photo]']
    : ['-map', '0:v:0', '-vf', fit];
  return (await runMediaProcess('ffmpeg', path, 'image', [...input, '-frames:v', '1', ...quality, '-threads', '2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], options)).stdout;
}

/** Bound vision dimensions as well as bytes, including HEIC uploads. */
export async function imageForModel(path: string, options: ImageOptions = {}): Promise<Buffer> {
  try { return await renderImage(path, 1600, [], options); }
  catch (error) { throw new Error(`Could not prepare image for the model: ${error instanceof Error ? error.message : error}`); }
}

/** A JPEG a browser can show for formats it cannot (HEIC), at up to 2560 px. */
export async function imageForDisplay(path: string, options: ImageOptions = {}): Promise<Buffer> {
  try { return await renderImage(path, 2560, ['-q:v', '3'], { timeoutMs: 60_000, ...options }); }
  catch (error) { throw new Error(`Could not prepare image for display: ${error instanceof Error ? error.message : error}`); }
}
