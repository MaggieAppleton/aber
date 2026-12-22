// Cuts a long recording into pieces the transcription API accepts, with no ffmpeg: each format is parsed just enough
// to find where its frames, pages or blocks start. Files are read in windows from storage and never held whole.
// Cuts land in the quietest spot shortly before the time target, found from what each frame costs to encode
// (VBR frames of silence are tiny), so a word is rarely split. Formats are mp4/m4a (also fragmented), webm, mp3,
// wav, ogg (opus/vorbis) and flac.
export type Reader = (offset: number, length: number) => Promise<Uint8Array>;
export interface Piece { bytes: Uint8Array; seconds: number; mime: string; ext: string }
export type AudioKind = 'mp4' | 'webm' | 'mp3' | 'wav' | 'ogg' | 'flac';
export interface SplitOptions { chunkSeconds?: number; maxBytes?: number }
export class UnsupportedAudioError extends Error {}

export const MAX_PIECE_BYTES = 24_000_000;
const SAFETY = 150_000; // headroom for the rebuilt header and form framing
const LOOKBACK_SECONDS = 60; // how far before the target a quieter cut may be taken
const QUIET_SECONDS = 0.3; // the length of quiet a cut is judged on

const u16 = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const le32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const tag = (b: Uint8Array, o: number, n = 4) => String.fromCharCode(...b.subarray(o, o + n));
const ascii = (text: string) => new TextEncoder().encode(text);
const concat = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

/** What a file is, from its first bytes. */
export function sniffAudio(head: Uint8Array): AudioKind | undefined {
  if (head.length >= 12 && tag(head, 4) === 'ftyp') return 'mp4';
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  if (tag(head, 0) === 'OggS') return 'ogg';
  if (tag(head, 0) === 'fLaC') return 'flac';
  if ((tag(head, 0) === 'RIFF' || tag(head, 0) === 'RF64') && tag(head, 8) === 'WAVE') return 'wav';
  if (tag(head, 0, 3) === 'ID3' || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)) return 'mp3';
  return undefined;
}

/** Reads from `read` in large windows so walking many small elements costs few requests. */
function windowed(read: Reader, size: number, window = 4 << 20): Reader {
  let base = 0; let buffer: Uint8Array = new Uint8Array(0);
  return async (offset, length) => {
    length = Math.max(0, Math.min(length, size - offset));
    if (offset >= base && offset + length <= base + buffer.length) return buffer.subarray(offset - base, offset - base + length);
    if (length >= window) return read(offset, length);
    base = offset; buffer = await read(offset, Math.min(window, size - offset));
    return buffer.subarray(0, length);
  };
}

interface Unit { at: number; len: number; seconds: number; cost: number; cuttable?: boolean }

/**
 * Chooses where each piece ends. A piece ends near `chunkSeconds` (or earlier when it would pass `maxBytes`), at the
 * quietest cuttable unit within the lookback window. `fill` lets a format compute `cost` lazily for just that window.
 */
async function plan(units: Unit[], options: Required<SplitOptions>, headerBytes: number, fill?: (from: number, to: number) => Promise<void>): Promise<[number, number][]> {
  const limit = options.maxBytes - headerBytes - Math.min(SAFETY, options.maxBytes / 20);
  const timed = units.some(unit => unit.seconds > 0);
  const result: [number, number][] = [];
  for (let from = 0; from < units.length;) {
    let hard = from, seconds = 0, bytes = 0;
    while (hard < units.length && seconds < options.chunkSeconds && bytes + units[hard]!.len <= limit) { seconds += units[hard]!.seconds; bytes += units[hard]!.len; hard++; }
    if (hard === from) throw new UnsupportedAudioError('One audio frame is larger than the transcription limit');
    if (hard >= units.length) { result.push([from, units.length]); break; }
    // The earliest cut considered: LOOKBACK_SECONDS before the target (or the last quarter of the bytes when size is the limit).
    let lo = hard; let back = 0, backBytes = 0;
    while (lo > from + 1 && (timed ? back < Math.min(LOOKBACK_SECONDS, options.chunkSeconds / 2) : backBytes < limit / 4)) { lo--; back += units[lo]!.seconds; backBytes += units[lo]!.len; }
    await fill?.(Math.max(0, lo - 40), Math.min(units.length, hard + 40));
    let best = hard, bestScore = Infinity;
    for (let cut = hard; cut >= lo; cut--) {
      if (units[cut]!.cuttable === false) continue;
      // The score is the cost of the unit run around the cut, per second of that run.
      let a = cut, b = cut, span = 0, cost = 0;
      while (span < QUIET_SECONDS && (a > from || b < units.length)) {
        if (a > from) { a--; span += units[a]!.seconds; cost += units[a]!.cost; }
        if (b < units.length && span < QUIET_SECONDS) { cost += units[b]!.cost; span += units[b]!.seconds; b++; }
        if (!timed && b - a > 40) break;
      }
      const score = cost / (span || 1);
      if (score < bestScore - 1e-9) { bestScore = score; best = cut; }
    }
    if (units[best]!.cuttable === false) best = hard;
    if (best <= from) best = hard;
    result.push([from, best]); from = best;
  }
  return result;
}

/** Walks a file as units, then yields the pieces. Contiguous formats (mp3, ogg, flac, wav) are `header + one byte range`. */
export async function* splitAudio(read: Reader, size: number, options: SplitOptions = {}): AsyncGenerator<Piece> {
  const full: Required<SplitOptions> = { chunkSeconds: options.chunkSeconds ?? 480, maxBytes: options.maxBytes ?? MAX_PIECE_BYTES };
  const kind = sniffAudio(await read(0, 32));
  if (!kind) throw new UnsupportedAudioError('This audio format cannot be cut into pieces here. Use M4A, MP3, WAV, WebM, OGG or FLAC, or a file under 24 MB');
  const splitter = { mp4: splitMp4, webm: splitWebm, mp3: splitMp3, wav: splitWav, ogg: splitOgg, flac: splitFlac }[kind];
  yield* splitter(windowed(read, size), size, full);
}

// ---------- MP3 ----------
const MP3_BITRATES: Record<string, number[]> = {
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0], '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
};
const MP3_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

const bitsAt = (b: Uint8Array, bit: number, n: number) => { let v = 0; for (let i = 0; i < n; i++) v = v * 2 + ((b[(bit + i) >> 3]! >> (7 - ((bit + i) & 7))) & 1); return v; };

async function* splitMp3(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  let o = 0;
  const lead = await read(0, 10);
  if (tag(lead, 0, 3) === 'ID3') o = 10 + (((lead[6]! & 0x7f) << 21) | ((lead[7]! & 0x7f) << 14) | ((lead[8]! & 0x7f) << 7) | (lead[9]! & 0x7f)) + (lead[5]! & 0x10 ? 10 : 0);
  const units: Unit[] = [];
  while (o + 4 <= size) {
    const h = await read(o, 4);
    const version = (h[1]! >> 3) & 3, layer = (h[1]! >> 1) & 3, bitrateIndex = h[2]! >> 4, rateIndex = (h[2]! >> 2) & 3;
    const valid = h[0] === 0xff && (h[1]! & 0xe0) === 0xe0 && version !== 1 && (layer === 1 || layer === 2) && bitrateIndex !== 0 && bitrateIndex !== 15 && rateIndex !== 3;
    if (!valid) {
      // Resync over junk, but stop at the end (an ID3v1 tag or padding).
      let found = -1; const probe = await read(o + 1, Math.min(65536, size - o - 1));
      for (let i = 0; i + 1 < probe.length; i++) if (probe[i] === 0xff && (probe[i + 1]! & 0xe0) === 0xe0 && (probe[i + 1]! & 0x06) !== 0 && (probe[i + 1]! & 0x18) !== 0x08) { found = o + 1 + i; break; }
      if (found < 0 || units.length === 0) break;
      o = found; continue;
    }
    const mpeg1 = version === 3, protectedByCrc = (h[1]! & 1) === 0;
    const bitrate = MP3_BITRATES[`${mpeg1 ? 1 : 2}-${layer === 1 ? 3 : 2}`]![bitrateIndex]! * 1000, rate = MP3_RATES[version]![rateIndex]!;
    const samples = layer === 2 ? 1152 : mpeg1 ? 1152 : 576;
    const length = Math.floor((layer === 2 ? 144 : mpeg1 ? 144 : 72) * bitrate / rate) + ((h[2]! >> 1) & 1);
    if (length < 4 || o + length > size) break;
    let cost = length;
    if (layer === 1) {
      // Layer III: frame size is flat in constant-bitrate files, so use the side info: nothing coded is silence, otherwise a lower global_gain is a quieter signal.
      const mono = (h[3]! >> 6) === 3; const side = await read(o + 4 + (protectedByCrc ? 2 : 0), mono ? 17 : 32);
      const first = (mpeg1 ? 9 + (mono ? 5 : 3) : 8 + (mono ? 1 : 2)) + (mpeg1 ? (mono ? 1 : 2) * 4 : 0);
      const channels = mono ? 1 : 2; const granuleBits = mpeg1 ? 59 : 63;
      const granule = (at: number) => bitsAt(side, at, 12) === 0 ? 0 : bitsAt(side, at + 21, 8); // no coded data = digital silence
      cost = granule(first) + (mpeg1 ? granule(first + channels * granuleBits) : 0);
    }
    const infoAt = 4 + (protectedByCrc ? 2 : 0) + (mpeg1 ? ((h[3]! >> 6) === 3 ? 17 : 32) : ((h[3]! >> 6) === 3 ? 9 : 17));
    const marker = !units.length ? tag(await read(o + infoAt, 4), 0) : '';
    // The Xing/Info frame states the whole file's length, which would be wrong for a piece, so pieces leave it out.
    if (marker !== 'Xing' && marker !== 'Info') units.push({ at: o, len: length, seconds: samples / rate, cost });
    o += length;
  }
  if (!units.length) throw new UnsupportedAudioError('No MP3 audio frames found');
  for (const [from, to] of await plan(units, options, 0)) {
    const first = units[from]!, last = units[to - 1]!;
    yield { bytes: await read(first.at, last.at + last.len - first.at), seconds: units.slice(from, to).reduce((n, u) => n + u.seconds, 0), mime: 'audio/mpeg', ext: 'mp3' };
  }
}

// ---------- WAV ----------
async function* splitWav(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  let o = 12; let fmt: Uint8Array | undefined; let dataAt = -1, dataLen = 0;
  while (o + 8 <= size) {
    const h = await read(o, 8); const id = tag(h, 0); const n = le32(h, 4);
    if (id === 'fmt ') fmt = (await read(o + 8, n)).slice();
    if (id === 'data') { dataAt = o + 8; dataLen = n === 0xffffffff || dataAt + n > size ? size - dataAt : n; break; }
    o += 8 + n + (n & 1);
  }
  if (!fmt || dataAt < 0) throw new UnsupportedAudioError('This WAV file has no readable audio');
  const view = new DataView(fmt.buffer, fmt.byteOffset, fmt.byteLength);
  let format = view.getUint16(0, true); const channels = view.getUint16(2, true), rate = view.getUint32(4, true), align = view.getUint16(12, true), bits = view.getUint16(14, true);
  if (format === 0xfffe && fmt.length >= 26) format = view.getUint16(24, true); // extensible: the real format code
  if (!align || !rate || !channels) throw new UnsupportedAudioError('This WAV file has an invalid format header');
  const per = Math.max(1, Math.round(rate / 10)); // 0.1 s of frames per unit
  const units: Unit[] = [];
  for (let at = dataAt; at < dataAt + dataLen;) {
    const len = Math.min(per * align, Math.floor((dataAt + dataLen - at) / align) * align); if (len <= 0) break;
    units.push({ at, len, seconds: len / align / rate, cost: 0 }); at += len;
  }
  const energy = async (from: number, to: number) => {
    const sampleBytes = bits >> 3; if (![1, 2, 3, 4].includes(sampleBytes) || units[from]!.cost) return;
    for (let i = from; i < to; i++) {
      const data = await read(units[i]!.at, units[i]!.len); let sum = 0, n = 0;
      const step = Math.max(1, Math.floor(units[i]!.len / align / 400)) * align; // about 400 frames per unit is plenty
      for (let p = 0; p + sampleBytes <= data.length; p += step, n++) {
        let v: number;
        if (sampleBytes === 1) v = (data[p]! - 128) / 128;
        else if (sampleBytes === 2) v = ((data[p]! | (data[p + 1]! << 8)) << 16 >> 16) / 32768;
        else if (sampleBytes === 3) v = ((data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16)) << 8 >> 8) / 8388608;
        else v = format === 3 ? new DataView(data.buffer, data.byteOffset + p, 4).getFloat32(0, true) : (data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16) | (data[p + 3]! << 24)) / 2147483648;
        sum += v * v;
      }
      units[i]!.cost = Math.sqrt(sum / Math.max(1, n)) * units[i]!.seconds + 1e-12;
    }
  };
  const head = (n: number) => { const h = new Uint8Array(44 + fmt!.length - 16); const d = new DataView(h.buffer); h.set(ascii('RIFF'), 0); d.setUint32(4, h.length - 8 + n, true); h.set(ascii('WAVE'), 8); h.set(ascii('fmt '), 12); d.setUint32(16, fmt!.length, true); h.set(fmt!, 20); h.set(ascii('data'), 20 + fmt!.length); d.setUint32(24 + fmt!.length, n, true); return h; };
  for (const [from, to] of await plan(units, options, 44 + fmt.length, energy)) {
    const first = units[from]!, last = units[to - 1]!; const n = last.at + last.len - first.at;
    yield { bytes: concat([head(n), await read(first.at, n)]), seconds: units.slice(from, to).reduce((s, u) => s + u.seconds, 0), mime: 'audio/wav', ext: 'wav' };
  }
}

// ---------- Ogg (Opus and Vorbis) ----------
let crcTable: Uint32Array | undefined;
function oggCrc(data: Uint8Array): number {
  if (!crcTable) { crcTable = new Uint32Array(256); for (let i = 0; i < 256; i++) { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1; crcTable[i] = r >>> 0; } }
  let crc = 0; for (let i = 0; i < data.length; i++) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ data[i]!) & 0xff]!) >>> 0;
  return crc;
}

async function* splitOgg(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  const pages: { at: number; len: number; granule: number; flags: number; unit: Unit }[] = [];
  let rate = 0; let headerEnd = -1;
  for (let o = 0; o + 27 <= size;) {
    const h = await read(o, 27 + 255); if (tag(h, 0) !== 'OggS') throw new UnsupportedAudioError('Damaged Ogg file');
    const segments = h[26]!; let body = 0; for (let i = 0; i < segments; i++) body += h[27 + i]!;
    const len = 27 + segments + body; if (o + len > size) break;
    const granuleHigh = le32(h, 10), granuleLow = le32(h, 6); const none = granuleHigh === 0xffffffff && granuleLow === 0xffffffff;
    const granule = none ? -1 : granuleHigh * 2 ** 32 + granuleLow;
    if (!pages.length) {
      const first = await read(o + 27 + segments, Math.min(body, 40));
      if (tag(first, 0, 8) === 'OpusHead') rate = 48000; else if (first[0] === 1 && tag(first, 1, 6) === 'vorbis') rate = le32(first, 12);
      else throw new UnsupportedAudioError('This Ogg file does not contain Opus or Vorbis audio');
    }
    pages.push({ at: o, len, granule, flags: h[5]!, unit: { at: o, len, seconds: 0, cost: len, cuttable: (h[5]! & 1) === 0 } });
    o += len;
  }
  let previous = 0;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!;
    if (headerEnd < 0 && page.granule > 0) headerEnd = i;
    if (headerEnd >= 0 && page.granule >= 0) { page.unit.seconds = Math.max(0, page.granule - previous) / rate; previous = page.granule; }
    else if (page.granule === 0) previous = 0;
  }
  if (headerEnd < 0) throw new UnsupportedAudioError('No Ogg audio pages found');
  const header = await read(0, pages[headerEnd]!.at);
  const audio = pages.slice(headerEnd);
  const units = audio.map(page => page.unit);
  const sequence0 = Math.max(2, headerEnd);
  for (const [from, to] of await plan(units, options, header.length)) {
    const parts: Uint8Array[] = [header]; let sequence = sequence0; let seconds = 0;
    const base = audio.slice(0, from).reduce((n, page) => Math.max(n, page.granule), 0); // granule positions restart at the piece
    const span = audio[to - 1]!.at + audio[to - 1]!.len - audio[from]!.at;
    const body = (await read(audio[from]!.at, span)).slice();
    for (let i = from; i < to; i++) {
      const at = audio[i]!.at - audio[from]!.at; const page = body.subarray(at, at + audio[i]!.len);
      page[5] = (page[5]! & ~0x05) | (i === to - 1 ? 0x04 : 0); // never "continued"; the last page ends the stream
      new DataView(page.buffer, page.byteOffset, page.byteLength).setUint32(18, sequence++, true);
      const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
      if (audio[i]!.granule >= 0) { const g = audio[i]!.granule - base; view.setUint32(6, g % 2 ** 32, true); view.setUint32(10, Math.floor(g / 2 ** 32), true); }
      view.setUint32(22, 0, true); view.setUint32(22, oggCrc(page), true);
      seconds += audio[i]!.unit.seconds;
    }
    parts.push(body);
    yield { bytes: concat(parts), seconds, mime: 'audio/ogg', ext: 'ogg' };
  }
}

// ---------- FLAC ----------
const crc8 = (b: Uint8Array) => { let crc = 0; for (const byte of b) { crc ^= byte; for (let k = 0; k < 8; k++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff; } return crc; };

async function* splitFlac(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  let o = 4; let streamInfo: Uint8Array | undefined;
  for (;;) {
    const h = await read(o, 4); const last = (h[0]! & 0x80) !== 0, type = h[0]! & 0x7f, n = (h[1]! << 16) | (h[2]! << 8) | h[3]!;
    if (type === 0) streamInfo = (await read(o + 4, n)).slice();
    o += 4 + n; if (last || o >= size) break;
  }
  if (!streamInfo || streamInfo.length < 34) throw new UnsupportedAudioError('This FLAC file has no stream info');
  const rate = (streamInfo[10]! << 12) | (streamInfo[11]! << 4) | (streamInfo[12]! >> 4);
  const declaredMin = (streamInfo[4]! << 16) | (streamInfo[5]! << 8) | streamInfo[6]!;
  const minFrame = declaredMin > 0 ? declaredMin : 16; // no frame starts closer than this, which keeps false header matches inside a frame out
  const header = (() => { // 'fLaC' + only STREAMINFO (marked last), with the total sample count and checksum cleared since pieces are partial
    const info = streamInfo!.slice(0, 34); info.fill(0, 14, 34); info[13] &= 0xf0;
    return concat([ascii('fLaC'), new Uint8Array([0x80, 0, 0, 34]), info]);
  })();
  const starts: { at: number; seconds: number }[] = [];
  const window = 4 << 20; let skipUntil = 0;
  for (let at = o; at < size;) {
    const data = await read(at, Math.min(window, size - at)); const last = at + data.length >= size;
    const scanEnd = last ? data.length - 16 : data.length - 64; // a frame header is at most 16 bytes; the next window re-reads the tail
    for (let i = 0; i < scanEnd; i++) {
      if (at + i < skipUntil || data[i] !== 0xff || (data[i + 1]! & 0xfe) !== 0xf8) continue;
      const blockCode = data[i + 2]! >> 4, rateCode = data[i + 2]! & 15;
      if (blockCode === 0 || rateCode === 15 || (data[i + 3]! & 1)) continue;
      let p = i + 4; const lead = data[p]!; const extra = lead < 0x80 ? 0 : lead < 0xc0 ? -1 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : lead < 0xf8 ? 3 : lead < 0xfc ? 4 : lead < 0xfe ? 5 : 6;
      if (extra < 0) continue; p += 1 + extra;
      let blocksize = blockCode === 1 ? 192 : blockCode <= 5 ? 576 << (blockCode - 2) : blockCode >= 8 ? 256 << (blockCode - 8) : 0;
      if (blockCode === 6) { blocksize = data[p]! + 1; p += 1; } else if (blockCode === 7) { blocksize = u16(data, p) + 1; p += 2; }
      let sampleRate = rate;
      if (rateCode === 12) { sampleRate = data[p]! * 1000; p += 1; } else if (rateCode === 13) { sampleRate = u16(data, p); p += 2; } else if (rateCode === 14) { sampleRate = u16(data, p) * 10; p += 2; }
      if (crc8(data.subarray(i, p)) !== data[p]) continue;
      starts.push({ at: at + i, seconds: blocksize / (sampleRate || rate || 44100) });
      skipUntil = at + i + minFrame;
    }
    if (last) break;
    at += scanEnd;
  }
  const unique = starts.filter((item, i) => i === 0 || item.at > starts[i - 1]!.at);
  if (!unique.length) throw new UnsupportedAudioError('No FLAC audio frames found');
  const units: Unit[] = unique.map((frame, i) => { const len = (unique[i + 1]?.at ?? size) - frame.at; return { at: frame.at, len, seconds: frame.seconds, cost: len }; });
  for (const [from, to] of await plan(units, options, header.length)) {
    const first = units[from]!, last = units[to - 1]!;
    yield { bytes: concat([header, await read(first.at, last.at + last.len - first.at)]), seconds: units.slice(from, to).reduce((n, u) => n + u.seconds, 0), mime: 'audio/flac', ext: 'flac' };
  }
}

// ---------- MP4 / M4A (iPhone Voice Memos, and Safari recordings) ----------
interface Box { type: string; start: number; end: number; body: number }
function boxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  for (let o = start; o + 8 <= end;) {
    let size = u32(b, o); let body = o + 8;
    if (size === 1) { size = u64(b, o + 8); body = o + 16; } else if (size === 0) size = end - o;
    if (size < 8) break;
    out.push({ type: tag(b, o + 4), start: o, end: Math.min(o + size, end), body });
    o += size;
  }
  return out;
}
const child = (b: Uint8Array, parent: Box, type: string, skip = 0) => boxes(b, parent.body + skip, parent.end).find(x => x.type === type);
function mk(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(parts); const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length); out.set(ascii(type), 4); out.set(body, 8); return out;
}
const be = (...values: number[]) => { const out = new Uint8Array(values.length * 4); const dv = new DataView(out.buffer); values.forEach((v, i) => dv.setUint32(i * 4, v)); return out; };
const zeros = (n: number) => new Uint8Array(n);
const matrix = () => be(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

async function* splitMp4(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  // Top-level boxes: only their headers are read. iPhone files put moov at the end.
  const top: { type: string; at: number; len: number }[] = [];
  for (let o = 0; o + 8 <= size;) {
    const h = await read(o, 16); let s = u32(h, 0);
    if (s === 1) s = u64(h, 8); else if (s === 0) s = size - o;
    if (s < 8) break;
    top.push({ type: tag(h, 4), at: o, len: Math.min(s, size - o) }); o += s;
  }
  const moovBox = top.find(b => b.type === 'moov');
  if (!moovBox) throw new UnsupportedAudioError('Not an M4A file: no moov box');
  const m = (await read(moovBox.at, moovBox.len)).slice();
  const moov: Box = { type: 'moov', start: 0, end: m.length, body: 8 };
  const trak = boxes(m, moov.body, moov.end).filter(x => x.type === 'trak').find(t => { const mdia = child(m, t, 'mdia'); const hdlr = mdia && child(m, mdia, 'hdlr'); return hdlr && tag(m, hdlr.body + 8) === 'soun'; });
  if (!trak) throw new UnsupportedAudioError('No audio track in this file');
  const mdia = child(m, trak, 'mdia')!; const mdhd = child(m, mdia, 'mdhd')!;
  const timescale = u32(m, mdhd.body + (m[mdhd.body] === 1 ? 20 : 12));
  if (top.some(b => b.type === 'moof')) return yield* splitFragmentedMp4(read, size, options, top, m, moov, timescale);
  const stbl = child(m, child(m, mdia, 'minf')!, 'stbl')!;
  const stsd = child(m, stbl, 'stsd')!, stts = child(m, stbl, 'stts')!, stsz = child(m, stbl, 'stsz')!, stsc = child(m, stbl, 'stsc')!;
  const stco = child(m, stbl, 'stco') ?? child(m, stbl, 'co64')!; const wide = stco.type === 'co64';
  const count = u32(m, stsz.body + 8); const fixed = u32(m, stsz.body + 4);
  const sizes = Array.from({ length: count }, (_, i) => fixed || u32(m, stsz.body + 12 + i * 4));
  const deltas: number[] = [];
  for (let i = 0, n = u32(m, stts.body + 4); i < n; i++) { const c = u32(m, stts.body + 8 + i * 8), d = u32(m, stts.body + 12 + i * 8); for (let k = 0; k < c; k++) deltas.push(d); }
  const chunks = u32(m, stco.body + 4);
  const chunkOffset = (i: number) => wide ? u64(m, stco.body + 8 + i * 8) : u32(m, stco.body + 8 + i * 4);
  const runs = Array.from({ length: u32(m, stsc.body + 4) }, (_, i) => ({ first: u32(m, stsc.body + 8 + i * 12), per: u32(m, stsc.body + 12 + i * 12) }));
  const offsets: number[] = []; let sample = 0;
  for (let c = 0; c < chunks; c++) {
    const run = [...runs].reverse().find(r => r.first <= c + 1)!; let o = chunkOffset(c);
    for (let k = 0; k < run.per && sample < count; k++, sample++) { offsets.push(o); o += sizes[sample]!; }
  }
  if (!count || offsets.length < count) throw new UnsupportedAudioError('This M4A file has no readable audio samples');
  const stsdBytes = m.slice(stsd.start, stsd.end);
  const mvhd = (dur: number) => mk('mvhd', be(0, 0, 0, timescale, dur, 0x00010000), new Uint8Array([1, 0, 0, 0]), zeros(10), matrix(), zeros(24), be(2));
  const build = (from: number, to: number, mdatOffset: number) => {
    const n = to - from; const dur = deltas.slice(from, to).reduce((a, b) => a + b, 0);
    const stts2: number[] = []; let last = -1;
    for (const d of deltas.slice(from, to)) { if (d === last) stts2[stts2.length - 2]!++; else { stts2.push(1, d); last = d; } }
    const tkhd = mk('tkhd', be(3, 0, 0, 1, 0, dur), zeros(8), new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0]), matrix(), zeros(8));
    const mdhd2 = mk('mdhd', be(0, 0, 0, timescale, dur), new Uint8Array([0x55, 0xc4, 0, 0]));
    const hdlr = mk('hdlr', be(0, 0), ascii('soun'), zeros(12), zeros(1));
    const dinf = mk('dinf', mk('dref', be(0, 1), mk('url ', be(1))));
    const stbl2 = mk('stbl', stsdBytes, mk('stts', be(0, stts2.length / 2, ...stts2)), mk('stsc', be(0, 1, 1, n, 1)), mk('stsz', be(0, 0, n, ...sizes.slice(from, to))), mk('stco', be(0, 1, mdatOffset)));
    return { moov2: mk('moov', mvhd(dur), mk('trak', tkhd, mk('mdia', mdhd2, hdlr, mk('minf', mk('smhd', be(0)), dinf, stbl2)))), seconds: dur / timescale };
  };
  const ftyp = mk('ftyp', ascii('M4A '), be(0), ascii('M4A mp42isom'));
  const units: Unit[] = sizes.map((len, i) => ({ at: offsets[i]!, len, seconds: deltas[i]! / timescale, cost: len }));
  // The rebuilt moov grows with the sample count, so leave room for four bytes a sample.
  for (const [from, to] of await plan(units, options, 1000 + 4 * Math.min(count, Math.ceil(options.chunkSeconds * 2 * timescale / Math.max(1, deltas[0] ?? 1024)))) ) {
    const span = await read(offsets[from]!, offsets[to - 1]! + sizes[to - 1]! - offsets[from]!);
    const data = concat(Array.from({ length: to - from }, (_, i) => span.subarray(offsets[from + i]! - offsets[from]!, offsets[from + i]! - offsets[from]! + sizes[from + i]!)));
    const first = build(from, to, 0);
    const { moov2, seconds } = build(from, to, ftyp.length + first.moov2.length + 8);
    yield { bytes: concat([ftyp, moov2, mk('mdat', data)]), seconds, mime: 'audio/mp4', ext: 'm4a' };
  }
}

/** Fragmented MP4 (what Safari's recorder writes): the init segment, then moof+mdat pairs that can be regrouped as they are. */
async function* splitFragmentedMp4(read: Reader, size: number, options: Required<SplitOptions>, top: { type: string; at: number; len: number }[], m: Uint8Array, moov: Box, timescale: number): AsyncGenerator<Piece> {
  const init = concat([await read(top.find(b => b.type === 'ftyp')?.at ?? 0, top.find(b => b.type === 'ftyp')?.len ?? 0), m]);
  const trex = boxes(m, moov.body, moov.end).find(b => b.type === 'mvex');
  const defaultDuration = trex ? (() => { const t = child(m, trex, 'trex'); return t ? u32(m, t.body + 12) : 0; })() : 0;
  const units: Unit[] = [];
  for (let i = 0; i < top.length; i++) {
    const box = top[i]!; if (box.type !== 'moof') continue;
    const next = top[i + 1]; const len = box.len + (next?.type === 'mdat' ? next.len : 0);
    const moof = (await read(box.at, box.len)); const root: Box = { type: 'moof', start: 0, end: moof.length, body: 8 };
    let ticks = 0;
    for (const traf of boxes(moof, root.body, root.end).filter(b => b.type === 'traf')) {
      const tfhd = child(moof, traf, 'tfhd'); const trun = child(moof, traf, 'trun'); if (!tfhd || !trun) continue;
      const flags = u32(moof, tfhd.body) & 0xffffff; let p = tfhd.body + 8; if (flags & 1) p += 8; if (flags & 2) p += 4;
      const perSample = flags & 8 ? u32(moof, p) : defaultDuration;
      const trunFlags = u32(moof, trun.body) & 0xffffff; const n = u32(moof, trun.body + 4); let q = trun.body + 8; if (trunFlags & 1) q += 4; if (trunFlags & 4) q += 4;
      const stride = 4 * ((trunFlags & 0x100 ? 1 : 0) + (trunFlags & 0x200 ? 1 : 0) + (trunFlags & 0x400 ? 1 : 0) + (trunFlags & 0x800 ? 1 : 0));
      for (let k = 0; k < n; k++) ticks += trunFlags & 0x100 ? u32(moof, q + k * stride) : perSample;
    }
    units.push({ at: box.at, len, seconds: ticks / timescale, cost: len });
  }
  if (!units.length) throw new UnsupportedAudioError('No audio fragments found');
  for (const [from, to] of await plan(units, options, init.length)) {
    const first = units[from]!, last = units[to - 1]!;
    yield { bytes: concat([init, await read(first.at, last.at + last.len - first.at)]), seconds: units.slice(from, to).reduce((n, u) => n + u.seconds, 0), mime: 'audio/mp4', ext: 'm4a' };
  }
}

// ---------- WebM / Matroska (what Chrome's and Firefox's recorders write) ----------
function vint(b: Uint8Array, o: number, keepMarker: boolean): { value: number; len: number; unknown: boolean } {
  const first = b[o]!; let len = 1; while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  let value = keepMarker ? first : first & ((0x80 >> (len - 1)) - 1); let allOnes = (first & ((0x80 >> (len - 1)) - 1)) === (0x80 >> (len - 1)) - 1;
  for (let i = 1; i < len; i++) { value = value * 256 + b[o + i]!; if (b[o + i] !== 0xff) allOnes = false; }
  return { value, len, unknown: !keepMarker && allOnes };
}
const ebmlSize = (n: number) => { const out = new Uint8Array(8); out[0] = 0x01; let v = n; for (let i = 7; i >= 1; i--) { out[i] = v % 256; v = Math.floor(v / 256); } return out; };
const element = (id: number[], body: Uint8Array) => concat([new Uint8Array(id), ebmlSize(body.length), body]);
const CLUSTER = 0x1f43b675;
const TOP_LEVEL = new Set([CLUSTER, 0x1c53bb6b, 0x1254c367, 0x1043a770, 0x1941a469, 0x114d9b74, 0x1549a966, 0x1654ae6b]);

async function* splitWebm(read: Reader, size: number, options: Required<SplitOptions>): AsyncGenerator<Piece> {
  const head = await read(0, Math.min(size, 4096));
  const ebml = vint(head, 0, true); const ebmlLen = vint(head, ebml.len, false);
  const segStart = ebml.len + ebmlLen.len + ebmlLen.value;
  const seg = await read(segStart, 16); const segId = vint(seg, 0, true); const segSize = vint(seg, segId.len, false);
  if (segId.value !== 0x18538067) throw new UnsupportedAudioError('Not a WebM file');
  const bodyStart = segStart + segId.len + segSize.len;
  const segEnd = segSize.unknown ? size : Math.min(size, bodyStart + segSize.value);
  let scale = 1_000_000; let info: Uint8Array | undefined; let tracks: Uint8Array | undefined;
  const units: (Unit & { time: number; id: number; head: number })[] = [];
  // Blocks of one Cluster; returns where the Cluster ends (an unknown-size Cluster ends at the next top-level element).
  const walkCluster = async (o: number, hdr: number, sz: { value: number; unknown: boolean }): Promise<number> => {
    const end = sz.unknown ? segEnd : o + hdr + sz.value; let timecode = 0;
    for (let p = o + hdr; p + 2 <= end;) {
      const c = await read(p, 16); const cid = vint(c, 0, true);
      if (sz.unknown && TOP_LEVEL.has(cid.value)) return p;
      const cs = vint(c, cid.len, false); const clen = cid.len + cs.len + cs.value; const payload = p + cid.len + cs.len;
      if (cid.value === 0xe7) { timecode = 0; for (let i = 0; i < cs.value; i++) timecode = timecode * 256 + c[cid.len + cs.len + i]!; }
      else if (cid.value === 0xa3 || cid.value === 0xa0) {
        let blockAt = payload;
        if (cid.value === 0xa0) { // BlockGroup: its Block child holds the audio
          const group = await read(payload, 16); const bid = vint(group, 0, true); const bs = vint(group, bid.len, false);
          if (bid.value !== 0xa1) { p += clen; continue; }
          blockAt = payload + bid.len + bs.len;
        }
        const block = await read(blockAt, 8); const track = vint(block, 0, false); const rel = ((block[track.len]! << 8) | block[track.len + 1]!) << 16 >> 16;
        units.push({ at: p, len: clen, seconds: 0, cost: clen, time: (timecode + rel) * scale / 1e9, id: cid.value, head: blockAt - p + track.len });
      }
      p += clen;
    }
    return end;
  };
  for (let o = bodyStart; o + 2 <= segEnd;) {
    const h = await read(o, 16); const id = vint(h, 0, true); const sz = vint(h, id.len, false);
    const hdr = id.len + sz.len; const total = sz.unknown ? segEnd - o : hdr + sz.value;
    if (id.value === CLUSTER) { o = await walkCluster(o, hdr, sz); continue; }
    if (id.value === 0x1549a966 || id.value === 0x1654ae6b) {
      const whole = (await read(o, total)).slice();
      if (id.value === 0x1654ae6b) tracks = whole; else {
        info = whole;
        for (let p = hdr; p + 2 <= whole.length;) { const cid = vint(whole, p, true); const cs = vint(whole, p + cid.len, false); if (cid.value === 0x2ad7b1) { scale = 0; for (let i = 0; i < cs.value; i++) scale = scale * 256 + whole[p + cid.len + cs.len + i]!; } p += cid.len + cs.len + cs.value; }
      }
    }
    if (sz.unknown) break;
    o += total;
  }
  if (!units.length || !tracks || !info) throw new UnsupportedAudioError('No audio blocks found in this WebM file');
  units.sort((a, b) => a.at - b.at);
  for (let i = 0; i < units.length; i++) units[i]!.seconds = Math.max(0, (units[i + 1]?.time ?? units[i]!.time + (units[i]!.time - (units[i - 1]?.time ?? units[i]!.time))) - units[i]!.time);
  // The rebuilt header keeps the codec description but not the original duration or seek positions.
  const infoBody = (() => { const kept: Uint8Array[] = []; const hdr = vint(info!, 4, false); const start = 4 + hdr.len; for (let p = start; p + 2 <= info!.length;) { const cid = vint(info!, p, true); const cs = vint(info!, p + cid.len, false); const end = p + cid.len + cs.len + cs.value; if (cid.value !== 0x4489) kept.push(info!.subarray(p, end)); p = end; } return concat(kept); })();
  const ebmlHeader = await read(0, segStart);
  const header = concat([ebmlHeader, new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), element([0x15, 0x49, 0xa9, 0x66], infoBody), tracks]);
  for (const [from, to] of await plan(units, options, header.length + 64)) {
    const parts: Uint8Array[] = [header]; let i = from;
    while (i < to) {
      // One new Cluster per 30 s at most, since block times inside a cluster are 16-bit offsets.
      const base = Math.round(units[i]!.time * 1e9 / scale); const blocks: Uint8Array[] = [];
      for (; i < to && (units[i]!.time * 1e9 / scale - base) * scale / 1e9 < 30; i++) {
        const u = units[i]!; const raw = (await read(u.at, u.len)).slice();
        const rel = Math.round(u.time * 1e9 / scale) - base;
        raw[u.head] = (rel >> 8) & 0xff; raw[u.head + 1] = rel & 0xff;
        blocks.push(raw);
      }
      const tc = new Uint8Array(8); let v = base; for (let k = 7; k >= 0; k--) { tc[k] = v % 256; v = Math.floor(v / 256); }
      parts.push(element([0x1f, 0x43, 0xb6, 0x75], concat([new Uint8Array([0xe7, 0x88]), tc, ...blocks])));
    }
    const last = units[to - 1]!;
    yield { bytes: concat(parts), seconds: Math.max(0, last.time + last.seconds - units[from]!.time), mime: 'audio/webm', ext: 'webm' };
  }
}
