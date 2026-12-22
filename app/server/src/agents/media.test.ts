import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createDatabase, migrate } from '../db/index.js';
import { imageForModel } from './image-input.js';
import { audioBoundaries, audioDuration, transcribeFile } from './transcribe.js';
import { recordedAdapter } from './adapters.js';
const exec = promisify(execFile);

it('resizes a real large image to a bounded vision input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aber-image-test-'));
  try {
    const input = join(directory, 'large.png'); const output = join(directory, 'bounded.jpg');
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=4096x2048', '-frames:v', '1', input]);
    const image = await imageForModel(input); await writeFile(output, image);
    const result = await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', output]);
    expect(JSON.parse(result.stdout).streams[0]).toMatchObject({ width: 1600, height: 800 });
    expect(image.length).toBeLessThan(2_000_000);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
it('splits long audio near silence and bounds silent-free chunks', () => {
  expect(audioBoundaries(1200, [450, 900, 920])).toEqual([0, 450, 920, 1200]);
  expect(audioBoundaries(1200, [])).toEqual([0, 480, 960, 1200]);
});
it('uses an SDK mock transcription model and records the adapter run', async () => {
  process.env.AGENT_MODE = 'fake'; const db = createDatabase(); migrate(db);
  try {
    const text = await transcribeFile(db, '/not-read-in-fake-mode.m4a', {}, 'Synthetic fixture transcript.');
    expect(text).toBe('Synthetic fixture transcript.');
    expect(db.prepare("SELECT model,status,cost_usd FROM agent_runs WHERE job='transcribe'").get()).toEqual({ model: 'gpt-transcribe', status: 'done', cost_usd: 0 });
  } finally { db.close(); }
});
it('retains already-incurred adapter cost if a later chunk fails', async () => {
  const old = process.env.AGENT_MODE; process.env.AGENT_MODE = 'live'; const db = createDatabase(); migrate(db);
  try {
    await expect(recordedAdapter(db, 'transcribe', 'gpt-transcribe', {}, async report => {
      report({ costUsd: 0.01, trace: [{ completedChunks: 1 }] }); throw new Error('Second chunk failed');
    })).rejects.toThrow('Second chunk failed');
    expect(db.prepare('SELECT status,cost_usd,trace_json FROM agent_runs').get()).toMatchObject({ status: 'failed', cost_usd: 0.01, trace_json: '[{"completedChunks":1}]' });
  } finally { process.env.AGENT_MODE = old; db.close(); }
});

/** What MediaRecorder writes: a live WebM stream with no duration or cues. */
async function recorderWebm(path: string, seconds: number, bitrate = '32k') {
  const { stdout } = await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'libopus', '-b:a', bitrate, '-f', 'webm', '-'], { encoding: 'buffer', maxBuffer: 100_000_000 });
  await writeFile(path, stdout);
}
it('measures the length of a MediaRecorder webm whose header has no duration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aber-webm-test-'));
  try {
    const input = join(directory, 'voice.webm'); await recorderWebm(input, 75);
    const header = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input]);
    expect(header.stdout.trim()).toBe('N/A');
    expect(await audioDuration(input)).toBeCloseTo(75, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const tiledHeic = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tiled-rotated.heic');
async function colourAt(path: string, x: number, y: number): Promise<number[]> {
  const { stdout } = await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', path, '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
  return [...stdout];
}
it('reads a tiled iPhone-style HEIC as the whole photo, upright, within the model size', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aber-heic-test-'));
  try {
    const output = join(directory, 'model.jpg'); await writeFile(output, await imageForModel(tiledHeic));
    const size = JSON.parse((await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', output])).stdout).streams[0];
    // 3000x1500 stored, rotated a quarter turn: a 1500x3000 portrait, scaled to fit 1600.
    expect(size).toMatchObject({ codec_name: 'mjpeg', width: 800, height: 1600 });
    const [blue, red, yellow, green] = await Promise.all([[50, 50], [750, 50], [50, 1550], [750, 1550]].map(([x, y]) => colourAt(output, x!, y!)));
    expect(blue![2]).toBeGreaterThan(200); expect(blue![0]).toBeLessThan(60);
    expect(red![0]).toBeGreaterThan(200); expect(red![2]).toBeLessThan(60);
    expect(yellow![0]).toBeGreaterThan(200); expect(yellow![1]).toBeGreaterThan(200); expect(yellow![2]).toBeLessThan(60);
    expect(green![1]).toBeGreaterThan(150); expect(green![0]).toBeLessThan(60);
    // The middle of the photo is the beige background, not a tile edge or fill.
    expect((await colourAt(output, 400, 800)).every(value => value > 180)).toBe(true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
