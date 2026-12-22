import { SELF } from 'cloudflare:test';
import { env as bindings } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import jpeg from 'jpeg-js';
import type { Env } from '../src/env.js';
import { heicToJpeg } from '../src/media/heic.js';
import { splitAudio, sniffAudio, UnsupportedAudioError } from '../src/media/split-audio.js';
import { multipartParts } from '../src/media/multipart.js';
import tiled from '../../server/src/agents/fixtures/tiled-rotated.heic?bytes';
import bigPhoto from './fixtures/big-photo.heic?bytes';
import photo24 from './fixtures/photo-24mp.heic?bytes';
import photo48 from './fixtures/photo-48mp.heic?bytes';
import { imageForModel } from '../shim/app-image-input.js';
import { bindMedia } from '../src/media/bucket.js';
import m4a from './fixtures/audio.m4a?bytes';
import fragmented from './fixtures/audio-fragmented.m4a?bytes';
import webm from './fixtures/audio.webm?bytes';
import mp3 from './fixtures/audio.mp3?bytes';
import ogg from './fixtures/audio.ogg?bytes';
import flac from './fixtures/audio.flac?bytes';
import wav from './fixtures/audio.wav?bytes';

const pixel = (image: { data: Uint8Array | Buffer; width: number }, x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];
const near = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]!) < 40);

describe('HEIC to JPEG in WebAssembly', () => {
  it('stitches and rotates a tiled iPhone-style photo (blue, red / yellow, green corners)', () => {
    const out = heicToJpeg(tiled, 1600);
    expect([out.width, out.height]).toEqual([800, 1600]);
    const image = jpeg.decode(out.jpeg, { useTArray: true });
    expect(near(pixel(image, 20, 20), [0, 0, 255])).toBe(true);
    expect(near(pixel(image, 780, 20), [255, 0, 0])).toBe(true);
    expect(near(pixel(image, 20, 1580), [255, 255, 0])).toBe(true);
    const green = pixel(image, 780, 1580); expect(green[1]).toBeGreaterThan(150); expect(green[0]).toBeLessThan(60);
  });
  it('shrinks a 12 megapixel photo to the requested edge', () => {
    const out = heicToJpeg(bigPhoto, 1600);
    expect([out.sourceWidth, out.sourceHeight]).toEqual([4000, 3000]);
    expect([out.width, out.height]).toEqual([1600, 1200]);
  });
  // iPhone sizes: 24 MP is 5712x4284 and 48 MP is 8064x6048, both 512 px tile grids with a red block in the stored top-left corner.
  // The 48 MP fixture is stored landscape and marked rotated like a portrait shot, so it shows as 6048x8064 with the red block top-right.
  for (const [name, bytes, w, h, rotated] of [['24 MP', photo24, 5712, 4284, false], ['48 MP portrait', photo48, 6048, 8064, true]] as const) {
    it(`converts a ${name} iPhone photo within the Worker's memory`, () => {
      const out = heicToJpeg(bytes, 2560);
      expect([out.sourceWidth, out.sourceHeight]).toEqual([w, h]);
      expect(Math.max(out.width, out.height)).toBe(2560);
      expect(out.height).toBe(Math.round(h * out.width / w));
      const image = jpeg.decode(out.jpeg, { useTArray: true });
      const red = rotated ? [image.width - 20, 20] as const : [20, 20] as const;
      const other = rotated ? [20, 20] as const : [image.width - 20, image.height - 20] as const;
      expect(near(pixel(image, red[0], red[1]), [255, 0, 0])).toBe(true);
      expect(near(pixel(image, other[0], other[1]), [255, 0, 0])).toBe(false);
      console.log(`${name}: peak WebAssembly memory ${(out.peakWasmBytes / 1048576).toFixed(1)} MiB`);
      expect(out.peakWasmBytes).toBeLessThan(48 * 1048576);
    });
  }
  it('refuses garbage clearly', () => { expect(() => heicToJpeg(new Uint8Array(100), 1600)).toThrow(); });
});

const reader = (bytes: Uint8Array) => async (offset: number, length: number) => bytes.slice(offset, offset + length);
async function pieces(bytes: Uint8Array, chunkSeconds = 15, maxBytes = 24_000_000) {
  const out = []; for await (const piece of splitAudio(reader(bytes), bytes.length, { chunkSeconds, maxBytes })) out.push(piece); return out;
}
// The fixtures are 40 s with silence at 10-12.5, 20-22.5 and 30-32.5 s, so a 15 s target should cut inside the first silence.
describe('audio cut for transcription', () => {
  for (const [name, bytes, ext] of [['m4a', m4a, 'm4a'], ['fragmented m4a', fragmented, 'm4a'], ['webm', webm, 'webm'], ['mp3', mp3, 'mp3'], ['ogg', ogg, 'ogg'], ['flac', flac, 'flac'], ['wav', wav, 'wav']] as const) {
    it(`cuts ${name} at a quiet point without losing time`, async () => {
      const out = await pieces(bytes);
      expect(out.length).toBeGreaterThanOrEqual(3);
      expect(out.every(piece => piece.ext === ext)).toBe(true);
      expect(out.reduce((n, piece) => n + piece.seconds, 0)).toBeCloseTo(40, 0);
      const firstCut = out[0]!.seconds;
      expect(firstCut).toBeGreaterThan(9.8); expect(firstCut).toBeLessThan(12.8);
      for (const piece of out) expect(sniffAudio(piece.bytes)).toBeTruthy();
    });
  }
  it('keeps every piece under the byte limit', async () => {
    const out = await pieces(m4a, 480, 30_000);
    expect(out.length).toBeGreaterThan(1);
    expect(out.every(piece => piece.bytes.length <= 30_000)).toBe(true);
  });
  it('says clearly when a format cannot be cut', async () => {
    await expect(pieces(new Uint8Array(64).fill(7))).rejects.toThrow(UnsupportedAudioError);
  });
});

describe('streaming multipart', () => {
  it('splits fields and files, including a boundary split across reads', async () => {
    const boundary = 'xBOUNDARYx';
    const file = new Uint8Array(200_000).map((_, i) => i % 251);
    const head = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\nhello\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.bin"\r\nContent-Type: audio/mp4\r\n\r\n`);
    const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
    const all = new Uint8Array([...head, ...file, ...tail]);
    const stream = new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < all.length; i += 7) controller.enqueue(all.subarray(i, i + 7)); controller.close(); } });
    const seen: { name: string; filename?: string; type: string; bytes: number[] }[] = [];
    for await (const part of multipartParts(stream, boundary)) {
      const chunks: number[] = []; for await (const chunk of part.body) for (const b of chunk) chunks.push(b);
      seen.push({ name: part.name, filename: part.filename, type: part.type, bytes: chunks });
    }
    expect(seen.map(p => [p.name, p.filename, p.type])).toEqual([['text', undefined, ''], ['files', 'a.bin', 'audio/mp4']]);
    expect(new TextDecoder().decode(new Uint8Array(seen[0]!.bytes))).toBe('hello');
    expect(seen[1]!.bytes).toEqual([...file]);
  });
});

async function login() {
  const res = await SELF.fetch('http://localhost/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-login-token-0000000000000002' }) });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
const json = { 'content-type': 'application/json' };
async function stage(cookie: string, name: string, type: string, bytes: Uint8Array) {
  const start = await SELF.fetch('http://localhost/api/uploads', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ name, type, size: bytes.length }) });
  expect(start.status).toBe(201);
  const { id, pieceBytes, pieces } = await start.json() as { id: string; pieceBytes: number; pieces: number };
  for (let n = 1; n <= pieces; n++) {
    const piece = await SELF.fetch(`http://localhost/api/uploads/${id}/parts/${n}`, { method: 'PUT', headers: { cookie }, body: bytes.slice((n - 1) * pieceBytes, n * pieceBytes) as BodyInit });
    expect(piece.status).toBe(200);
  }
  return { id, complete: await SELF.fetch(`http://localhost/api/uploads/${id}/complete`, { method: 'POST', headers: { cookie } }) };
}
const sha256 = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map(b => b.toString(16).padStart(2, '0')).join('');

describe('media routes', () => {
  it('stages a multi-piece upload, attaches it to a dump, and serves it back with ranges', async () => {
    const cookie = await login();
    const big = new Uint8Array(17 * 1024 * 1024).map((_, i) => (i * 7) & 255); // two pieces: 16 MB and 1 MB
    const { id, complete } = await stage(cookie, 'voice.m4a', 'audio/mp4', big);
    expect(complete.status).toBe(200);
    expect(((await complete.json()) as { sha256: string }).sha256).toBe(await sha256(big));
    const dump = await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ text: '', uploads: [id], from: 'web' }) });
    expect(dump.status).toBe(201);
    const world = await (await SELF.fetch(`http://localhost/api/dumps/${((await dump.json()) as { id: string }).id}`, { headers: { cookie } })).json() as any;
    expect(world.attachments[0]).toMatchObject({ mediaId: id, mime: 'audio/mp4', bytes: big.length });
    const head = await SELF.fetch(`http://localhost/media/${id}`, { headers: { cookie, range: 'bytes=16777210-16777225' } });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-range')).toBe(`bytes 16777210-16777225/${big.length}`);
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(big.subarray(16777210, 16777226));
    const suffix = await SELF.fetch(`http://localhost/media/${id}`, { headers: { cookie, range: 'bytes=-4' } });
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(big.subarray(big.length - 4));
    expect((await SELF.fetch(`http://localhost/media/${id}`, { headers: { cookie, range: `bytes=${big.length + 5}-` } })).status).toBe(416);
    // The same upload cannot be attached again once it has been used.
    expect((await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ uploads: [id] }) })).status).toBe(404);
  });

  it('refuses unfinished uploads, wrong piece sizes and anything over 250 MB, and never loses a file', async () => {
    const cookie = await login();
    const over = await SELF.fetch('http://localhost/api/uploads', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ name: 'x.bin', type: '', size: 251 * 1024 * 1024 }) });
    expect(over.status).toBe(413);
    const start = await (await SELF.fetch('http://localhost/api/uploads', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ name: 'a.jpg', type: 'image/jpeg', size: 100 }) })).json() as { id: string };
    expect((await SELF.fetch(`http://localhost/api/uploads/${start.id}/parts/1`, { method: 'PUT', headers: { cookie }, body: new Uint8Array(99) })).status).toBe(400);
    expect((await SELF.fetch(`http://localhost/api/uploads/${start.id}/complete`, { method: 'POST', headers: { cookie } })).status).toBe(400);
    expect((await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ uploads: [start.id] }) })).status).toBe(409);
  });

  it('takes a multipart form with a file (the Shortcut path), checking Idempotency-Key first', async () => {
    const bytes = new Uint8Array(5000).map((_, i) => i & 255);
    const form = () => { const f = new FormData(); f.set('text', 'a note'); f.set('from', 'shortcut'); f.append('files', new File([bytes], 'p.png', { type: 'image/png' })); f.append('files', new File([], 'empty.txt')); return f; };
    const capture = { authorization: 'Bearer test-capture-token-00000000000003', 'Idempotency-Key': 'k1' };
    const first = await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: capture, body: form() });
    expect(first.status).toBe(201);
    const { id: dumpId } = await first.json() as { id: string };
    expect((await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: capture, body: form() })).status).toBe(200);
    const cookie = await login();
    const dump = await (await SELF.fetch(`http://localhost/api/dumps/${dumpId}`, { headers: { cookie } })).json() as any;
    expect(dump.attachments).toHaveLength(1); // the empty file is skipped, as on the Node server
    expect(dump.attachments[0]).toMatchObject({ kind: 'image', bytes: bytes.length });
    const served = await SELF.fetch(`http://localhost/media/${dump.attachments[0].mediaId}`, { headers: { cookie } });
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
    const nothing = await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie }, body: (() => { const f = new FormData(); f.set('text', ' '); return f; })() });
    expect(nothing.status).toBe(400);
  });

  it('shows a HEIC as JPEG, keeps the original, and attaches via /api/media', async () => {
    const cookie = await login();
    const { id, complete } = await stage(cookie, 'IMG_1.HEIC', '', tiled);
    expect(complete.status).toBe(200);
    const row = await SELF.fetch('http://localhost/api/media', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ upload: id }) });
    expect(row.status).toBe(201);
    const stored = await row.json() as { mime: string; path: string };
    expect(stored.mime).toBe('image/heic');
    const shown = await SELF.fetch(`http://localhost/media/${id}`, { headers: { cookie } });
    expect(shown.headers.get('content-type')).toBe('image/jpeg');
    const decoded = jpeg.decode(new Uint8Array(await shown.arrayBuffer()), { useTArray: true });
    expect([decoded.width, decoded.height]).toEqual([1280, 2560]);
    const original = await SELF.fetch(`http://localhost/media/${id}?original`, { headers: { cookie } });
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(tiled);
    expect(await (bindings as unknown as Env).MEDIA!.head(`media/${stored.path}.display.jpg`)).not.toBeNull(); // kept for next time
  });

  for (const [name, bytes] of [['24 MP', photo24], ['48 MP', photo48]] as const) {
    it(`keeps, shows and feeds the model a ${name} HEIC from the browser and the Shortcut`, async () => {
      const cookie = await login();
      const { id, complete } = await stage(cookie, 'IMG_BIG.HEIC', '', bytes);
      expect(complete.status).toBe(200);
      const row = await SELF.fetch('http://localhost/api/media', { method: 'POST', headers: { cookie, ...json }, body: JSON.stringify({ upload: id }) });
      expect(row.status).toBe(201);
      const stored = await row.json() as { path: string };
      const form = new FormData(); form.set('text', 'big'); form.set('from', 'shortcut'); form.append('files', new File([bytes as unknown as BlobPart], 'IMG_BIG.HEIC', { type: 'image/heic' }));
      const sent = await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { authorization: 'Bearer test-capture-token-00000000000003' }, body: form });
      expect(sent.status).toBe(201);
      const dump = await (await SELF.fetch(`http://localhost/api/dumps/${((await sent.json()) as { id: string }).id}`, { headers: { cookie } })).json() as any;
      for (const mediaId of [id, dump.attachments[0].mediaId]) {
        const shown = await SELF.fetch(`http://localhost/media/${mediaId}`, { headers: { cookie } });
        expect(shown.headers.get('content-type')).toBe('image/jpeg');
        expect(Math.max(jpeg.decode(new Uint8Array(await shown.arrayBuffer()), { useTArray: true }).height, 0)).toBeGreaterThan(1900);
        const original = await SELF.fetch(`http://localhost/media/${mediaId}?original`, { headers: { cookie } });
        expect(new Uint8Array(await original.arrayBuffer())).toEqual(bytes);
      }
      bindMedia((bindings as unknown as Env).MEDIA);
      const model = jpeg.decode(await imageForModel(`/r2/media/${stored.path}`), { useTArray: true });
      expect(Math.max(model.width, model.height)).toBe(1600);
    });
  }
});
