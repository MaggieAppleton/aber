// HEIC/HEIF/AVIF to a bounded JPEG with no native code: libheif compiled to WebAssembly, run inside the Worker.
// libheif already stitches iPhone tile grids and applies the rotation, so the result is the whole, upright photo.
//
// A Worker has 128 MB. The library's own helpers (`display`) copy the whole picture into JavaScript as RGBA, which
// does not fit, so this talks to libheif directly: it decodes planar YCbCr (1.5 bytes a pixel), never makes a
// full-size RGB copy, and converts to RGB only while shrinking to the output size.
import wasmModule from 'libheif-js/libheif-wasm/libheif.wasm';
import factory from 'libheif-js/libheif-wasm/libheif.js';
import jpeg from 'jpeg-js';

/** A single-picture HEIC is decoded whole: 12 MP peaks near 60 MB of WebAssembly memory and the cost grows with pixels, so larger ones are refused clearly. */
export const HEIC_MAX_PIXELS = 20_000_000;
/** Tiled photos (every iPhone photo above 12 MP) are decoded one 512 px tile at a time, so memory does not grow with the picture. Same limit as the Node app. */
export const HEIC_MAX_TILED_PIXELS = 64_000_000;
const MAX_TILES = 1024;

export class ImageTooLargeError extends Error {}

// The emscripten loader probes Node globals it never needs once it is handed the compiled module.
Object.assign(globalThis, { __dirname: '/', __filename: '/libheif.js' });
type Lib = Record<string, any>;
let lib: Lib | undefined;
const heif = (): Lib => lib ??= (factory as unknown as (options: object) => Lib)({
  instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
    const instance = new WebAssembly.Instance(wasmModule as WebAssembly.Module, imports);
    done(instance, wasmModule as WebAssembly.Module);
    return instance.exports;
  },
  print: () => {}, printErr: () => {},
});

// Matrix coefficients (Kr, Kb) by the HEIF/ISO 23091 code; unspecified and unknown values use BT.601 like libheif does.
const COEFFICIENTS: Record<number, [number, number]> = { 1: [0.2126, 0.0722], 6: [0.299, 0.114], 5: [0.299, 0.114], 7: [0.212, 0.087], 9: [0.2627, 0.0593], 10: [0.2627, 0.0593] };

export interface HeicJpeg { jpeg: Uint8Array; width: number; height: number; sourceWidth: number; sourceHeight: number; peakWasmBytes: number }

type Plane = { cols: number; rows: number; data: Uint8Array | Uint16Array; stride: number };
const clamp = (v: number) => v < 0 ? 0 : v > 255 ? 255 : v;
const word = (m: Lib, at: number) => new Uint32Array(m.HEAPU8.buffer, at, 1)[0]!;

/** Reads the colour matrix, range, bit depth and the three planes of a decoded YCbCr picture. `pointer` is scratch memory (see heicToJpeg). */
function describePicture(m: Lib, picture: number, pointer: number) {
  let matrix = 6, full = 1, profile = 0;
  m._heif_image_get_nclx_color_profile(pointer, picture, pointer + 24);
  profile = word(m, pointer + 24);
  if (profile) { matrix = new Uint32Array(m.HEAPU8.buffer, profile + 12, 1)[0]!; full = m.HEAPU8[profile + 16]!; m._heif_nclx_color_profile_free(profile); }
  const bits = Math.max(8, m._heif_image_get_bits_per_pixel_range(picture, 0));
  // Views are made after the last call that could grow (and so move) WebAssembly memory.
  const planes = [0, 1, 2].map((channel): Plane => {
    const at = m._heif_image_get_plane_readonly(picture, channel, pointer + 20);
    const stride = word(m, pointer + 20);
    const rows = m._heif_image_get_height(picture, channel), cols = m._heif_image_get_width(picture, channel);
    const wide = bits > 8;
    return { cols, rows, data: wide ? new Uint16Array(m.HEAPU8.buffer, at, stride / 2 * rows) : new Uint8Array(m.HEAPU8.buffer, at, stride * rows), stride: wide ? stride / 2 : stride };
  }) as [Plane, Plane, Plane];
  return { matrix, full, bits, planes: planes as [Plane, Plane, Plane] };
}

/** One output pixel from averaged 8-bit-scale Y, Cb, Cr (Cb and Cr centred on 128). */
function writeRgb(out: Uint8Array, o: number, luma: number, cb: number, cr: number, matrix: number, full: number) {
  const [kr, kb] = COEFFICIENTS[matrix] ?? COEFFICIENTS[6]!;
  if (!full) { luma = (luma - 16) * 255 / 219; cb = cb * 255 / 224; cr = cr * 255 / 224; }
  const r = luma + 2 * (1 - kr) * cr, b = luma + 2 * (1 - kb) * cb, g = (luma - kr * r - kb * b) / (1 - kr - kb);
  out[o] = clamp(r); out[o + 1] = clamp(g); out[o + 2] = clamp(b); out[o + 3] = 255;
}

/** How many source columns (or rows) land on each of `target` output ones when `source` of them are shrunk to `target`. */
function share(source: number, target: number): Uint32Array {
  const counts = new Uint32Array(target);
  for (let i = 0; i < source; i++) counts[Math.floor(i * target / source)]!++;
  return counts;
}

/**
 * Decodes a grid photo one tile at a time, adding each tile's pixels into the output rows it falls on. Only the rows
 * a tile row touches are held (as sums), and a finished row is turned into RGB at once, so memory stays at about one tile.
 */
function tiledToRgb(m: Lib, handle: number, pointer: number, width: number, height: number, tw: number, th: number, tiling: { columns: number; rows: number; tileWidth: number; tileHeight: number; top: number; left: number }) {
  const out = new Uint8Array(tw * th * 4);
  const colShare = share(width, tw), rowShare = share(height, th);
  const maxRows = Math.ceil(tiling.tileHeight * th / height) + 2;
  const sums = [0, 1, 2].map(() => new Uint32Array(maxRows * tw));
  const [sumY, sumCb, sumCr] = sums as [Uint32Array, Uint32Array, Uint32Array];
  let colour: { matrix: number; full: number; bits: number } | undefined;
  let pending = -1, pendingRow = 0;
  const emit = (oy: number, row: number) => {
    const { matrix, full, bits } = colour!;
    const unit = 1 << (bits - 8);
    for (let ox = 0; ox < tw; ox++) {
      const i = row * tw + ox, n = colShare[ox]! * rowShare[oy]! * unit;
      writeRgb(out, (oy * tw + ox) * 4, sumY[i]! / n, sumCb[i]! / n - 128, sumCr[i]! / n - 128, matrix, full);
    }
  };
  for (let ty = 0; ty < tiling.rows; ty++) {
    const y0 = Math.max(0, ty * tiling.tileHeight - tiling.top), y1 = Math.min(height, (ty + 1) * tiling.tileHeight - tiling.top);
    if (y1 <= y0) continue;
    const oy0 = Math.floor(y0 * th / height), oy1 = Math.floor((y1 - 1) * th / height);
    // A row shared with the previous tile row keeps its sums, moved to the top of the buffers; everything else starts empty.
    for (const s of sums) { if (pending === oy0) { s.copyWithin(0, pendingRow * tw, (pendingRow + 1) * tw); s.fill(0, tw); } else s.fill(0); }
    pending = -1;
    for (let tx = 0; tx < tiling.columns; tx++) {
      const x0 = Math.max(0, tx * tiling.tileWidth - tiling.left), x1 = Math.min(width, (tx + 1) * tiling.tileWidth - tiling.left);
      if (x1 <= x0) continue;
      m._heif_image_handle_decode_image_tile(pointer, handle, pointer + 16, 0 /* YCbCr */, 1 /* 4:2:0 */, 0, tx, ty);
      if (word(m, pointer) !== 0) throw new Error('This image could not be decoded');
      const picture = word(m, pointer + 16);
      try {
        const info = describePicture(m, picture, pointer);
        colour ??= info;
        const [Y, Cb, Cr] = info.planes;
        const gx0 = tx * tiling.tileWidth - tiling.left, gy0 = ty * tiling.tileHeight - tiling.top;
        const cmap = new Int32Array(x1 - x0), omap = new Int32Array(x1 - x0);
        for (let x = x0; x < x1; x++) { cmap[x - x0] = Math.min(Cb.cols - 1, Math.floor((x - gx0) * Cb.cols / Y.cols)); omap[x - x0] = Math.floor(x * tw / width); }
        for (let y = y0; y < y1; y++) {
          const py = y - gy0, cy = Math.min(Cb.rows - 1, Math.floor(py * Cb.rows / Y.rows));
          const base = (Math.floor(y * th / height) - oy0) * tw, yRow = py * Y.stride, bRow = cy * Cb.stride, rRow = cy * Cr.stride;
          for (let x = x0; x < x1; x++) {
            const i = base + omap[x - x0]!, c = cmap[x - x0]!;
            sumY[i]! += Y.data[yRow + x - gx0]!; sumCb[i]! += Cb.data[bRow + c]!; sumCr[i]! += Cr.data[rRow + c]!;
          }
        }
      } finally { m._heif_image_release(picture); }
    }
    const complete = y1 === height || Math.floor(y1 * th / height) > oy1;
    for (let oy = oy0; oy <= (complete ? oy1 : oy1 - 1); oy++) emit(oy, oy - oy0);
    if (!complete) { pending = oy1; pendingRow = oy1 - oy0; }
  }
  return out;
}

export function heicToJpeg(bytes: Uint8Array, maxEdge: number, quality = 85): HeicJpeg {
  const m = heif();
  const decoder = new m.HeifDecoder();
  let image: { free(): void; handle: { $$: { ptr: number } }; get_width(): number; get_height(): number; is_primary(): boolean } | undefined;
  let pointer = 0, picture = 0;
  try {
    const images = decoder.decode(bytes) as typeof image[];
    // Keep every handle so they can all be released, but decode only the primary picture.
    image = images.find(item => item!.is_primary()) ?? images[0];
    for (const other of images) if (other !== image) other!.free();
    if (!image) throw new Error('No image found in this file');
    const width = image.get_width(), height = image.get_height();
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const tw = Math.max(1, Math.round(width * scale)), th = Math.max(1, Math.round(height * scale));
    // Scratch memory: a 12-byte error result at 0, three output words, then the image tiling record at 32.
    pointer = m._malloc(160);
    const handle = image.handle.$$.ptr;
    m._heif_image_handle_get_image_tiling(pointer, handle, 1, pointer + 32);
    const tiled = word(m, pointer) === 0 && word(m, pointer + 36) * word(m, pointer + 40) > 1;
    const result = (data: Uint8Array) => ({ jpeg: jpeg.encode({ data, width: tw, height: th }, quality).data as Uint8Array, width: tw, height: th, sourceWidth: width, sourceHeight: height, peakWasmBytes: m.HEAPU8.buffer.byteLength as number });

    if (tiled) {
      const [columns, rows, tileWidth, tileHeight] = [36, 40, 44, 48].map(at => word(m, pointer + at)) as [number, number, number, number];
      if (width * height > HEIC_MAX_TILED_PIXELS) throw new ImageTooLargeError(`${(width * height / 1e6).toFixed(0)} megapixels is too large to convert here (the limit is ${HEIC_MAX_TILED_PIXELS / 1e6} MP)`);
      if (columns * rows > MAX_TILES || !tileWidth || !tileHeight) throw new Error('Image tile grid is malformed or too large');
      // libheif reports the offsets as how much of the last tile is used, not how much is cropped away; the crop is the rest of that tile.
      const hidden = (used: number, tile: number) => used ? tile - used % tile : 0;
      const top = hidden(word(m, pointer + 60), tileHeight), left = hidden(word(m, pointer + 64), tileWidth);
      if (left + width > columns * tileWidth || top + height > rows * tileHeight) throw new Error('This image has a crop that cannot be converted here');
      return result(tiledToRgb(m, handle, pointer, width, height, tw, th, { columns, rows, tileWidth, tileHeight, top, left }));
    }

    if (width * height > HEIC_MAX_PIXELS) throw new ImageTooLargeError(`${(width * height / 1e6).toFixed(0)} megapixels is too large to convert here (the limit is ${HEIC_MAX_PIXELS / 1e6} MP for a photo that is not tiled)`);
    m._heif_decode_image(pointer, handle, pointer + 16, 0 /* YCbCr */, 1 /* 4:2:0 */, 0);
    if (word(m, pointer) !== 0) throw new Error('This image could not be decoded');
    picture = word(m, pointer + 16);
    const { matrix, full, bits, planes } = describePicture(m, picture, pointer);
    const shift = bits - 8;
    const out = new Uint8Array(tw * th * 4);
    const [Y, Cb, Cr] = planes;
    const average = (p: Plane, x0: number, x1: number, y0: number, y1: number) => {
      let sum = 0;
      for (let y = y0; y < y1; y++) for (let x = x0, row = y * p.stride; x < x1; x++) sum += p.data[row + x]!;
      return sum / ((x1 - x0) * (y1 - y0)) / (1 << shift);
    };
    for (let y = 0; y < th; y++) {
      const y0 = Math.min(height - 1, Math.floor(y * height / th)), y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) * height / th)));
      const cy0 = Math.min(Cb.rows - 1, Math.floor(y0 * Cb.rows / height)), cy1 = Math.max(cy0 + 1, Math.min(Cb.rows, Math.ceil(y1 * Cb.rows / height)));
      for (let x = 0; x < tw; x++) {
        const x0 = Math.min(width - 1, Math.floor(x * width / tw)), x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) * width / tw)));
        const cx0 = Math.min(Cb.cols - 1, Math.floor(x0 * Cb.cols / width)), cx1 = Math.max(cx0 + 1, Math.min(Cb.cols, Math.ceil(x1 * Cb.cols / width)));
        writeRgb(out, (y * tw + x) * 4, average(Y, x0, x1, y0, y1), average(Cb, cx0, cx1, cy0, cy1) - 128, average(Cr, cx0, cx1, cy0, cy1) - 128, matrix, full);
      }
    }
    return result(out);
  } finally {
    if (picture) m._heif_image_release(picture);
    if (pointer) m._free(pointer);
    image?.free();
    if (decoder.decoder) m.heif_context_free(decoder.decoder);
    lib = undefined; // WebAssembly memory only grows, so drop the whole instance and give the memory back
  }
}
