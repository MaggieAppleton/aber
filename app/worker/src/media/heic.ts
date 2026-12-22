// HEIC/HEIF/AVIF to a bounded JPEG with no native code: libheif compiled to WebAssembly, run inside the Worker.
// libheif already stitches iPhone tile grids and applies the rotation, so the result is the whole, upright photo.
//
// A Worker has 128 MB. The library's own helpers (`display`) copy the whole picture into JavaScript as RGBA, which
// does not fit, so this talks to libheif directly: it decodes planar YCbCr (1.5 bytes a pixel), never makes a
// full-size RGB copy, and converts to RGB only while shrinking to the output size.
import wasmModule from 'libheif-js/libheif-wasm/libheif.wasm';
import factory from 'libheif-js/libheif-wasm/libheif.js';
import jpeg from 'jpeg-js';

/** A 12 MP phone photo peaks near 60 MB of WebAssembly memory and the cost grows with pixels, so larger ones are refused clearly. */
export const HEIC_MAX_PIXELS = 20_000_000;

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

export interface HeicJpeg { jpeg: Uint8Array; width: number; height: number; sourceWidth: number; sourceHeight: number }

export function heicToJpeg(bytes: Uint8Array, maxEdge: number, quality = 85): HeicJpeg {
  const m = heif();
  const decoder = new m.HeifDecoder();
  let image: { free(): void; handle: { $$: { ptr: number } }; get_width(): number; get_height(): number; is_primary(): boolean } | undefined;
  let pointer = 0, picture = 0, profile = 0;
  try {
    const images = decoder.decode(bytes) as typeof image[];
    // Keep every handle so they can all be released, but decode only the primary picture.
    image = images.find(item => item!.is_primary()) ?? images[0];
    for (const other of images) if (other !== image) other!.free();
    if (!image) throw new Error('No image found in this file');
    const width = image.get_width(), height = image.get_height();
    if (width * height > HEIC_MAX_PIXELS) throw new ImageTooLargeError(`${(width * height / 1e6).toFixed(0)} megapixels is too large to convert here (the limit is ${HEIC_MAX_PIXELS / 1e6} MP)`);
    // Scratch memory: a 12-byte error result at 0, then three output words.
    pointer = m._malloc(32);
    const word = (at: number) => new Uint32Array(m.HEAPU8.buffer, pointer + at, 1)[0]!;
    m._heif_decode_image(pointer, image.handle.$$.ptr, pointer + 16, 0 /* YCbCr */, 1 /* 4:2:0 */, 0);
    if (word(0) !== 0) throw new Error('This image could not be decoded');
    picture = word(16);

    // The colour profile says which matrix and range the YCbCr values use.
    let matrix = 6, full = 1;
    m._heif_image_get_nclx_color_profile(pointer, picture, pointer + 24);
    profile = word(24);
    if (profile) { matrix = new Uint32Array(m.HEAPU8.buffer, profile + 12, 1)[0]!; full = m.HEAPU8[profile + 16]!; }
    const bits = Math.max(8, m._heif_image_get_bits_per_pixel_range(picture, 0));
    // Views are made after the last call that could grow (and so move) WebAssembly memory.
    const planes = [0, 1, 2].map(channel => {
      const at = m._heif_image_get_plane_readonly(picture, channel, pointer + 20);
      const stride = word(20);
      const rows = m._heif_image_get_height(picture, channel), cols = m._heif_image_get_width(picture, channel);
      const wide = bits > 8;
      return { cols, rows, data: wide ? new Uint16Array(m.HEAPU8.buffer, at, stride / 2 * rows) : new Uint8Array(m.HEAPU8.buffer, at, stride * rows), stride: wide ? stride / 2 : stride };
    });
    const shift = bits - 8;
    const [kr, kb] = COEFFICIENTS[matrix] ?? COEFFICIENTS[6]!;
    const kg = 1 - kr - kb;

    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const tw = Math.max(1, Math.round(width * scale)), th = Math.max(1, Math.round(height * scale));
    const [Y, Cb, Cr] = planes as [typeof planes[0], typeof planes[0], typeof planes[0]];
    const out = new Uint8Array(tw * th * 4);
    const clamp = (v: number) => v < 0 ? 0 : v > 255 ? 255 : v;
    const average = (p: typeof Y, x0: number, x1: number, y0: number, y1: number) => {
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
        let luma = average(Y, x0, x1, y0, y1), cb = average(Cb, cx0, cx1, cy0, cy1) - 128, cr = average(Cr, cx0, cx1, cy0, cy1) - 128;
        if (!full) { luma = (luma - 16) * 255 / 219; cb = cb * 255 / 224; cr = cr * 255 / 224; }
        const r = luma + 2 * (1 - kr) * cr, b = luma + 2 * (1 - kb) * cb, g = (luma - kr * r - kb * b) / kg;
        const o = (y * tw + x) * 4;
        out[o] = clamp(r); out[o + 1] = clamp(g); out[o + 2] = clamp(b); out[o + 3] = 255;
      }
    }
    return { jpeg: jpeg.encode({ data: out, width: tw, height: th }, quality).data as Uint8Array, width: tw, height: th, sourceWidth: width, sourceHeight: height };
  } finally {
    if (profile) m._heif_nclx_color_profile_free(profile);
    if (picture) m._heif_image_release(picture);
    if (pointer) m._free(pointer);
    image?.free();
    if (decoder.decoder) m.heif_context_free(decoder.decoder);
    lib = undefined; // WebAssembly memory only grows, so drop the whole instance and give the 60+ MB back
  }
}
