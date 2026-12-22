import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, migrate, type Database } from '../db/index.js';
import { createTools } from './index.js';
import { executeJob } from '../jobs/handlers.js';
import { buildPublicWorld } from '../export/public-snapshot.js';
import { listImageReviews, publicImages, modelImages } from './image-privacy.js';
import { withImageScripts, type ImageJudgement } from '../agents/jobs/image-privacy.js';
import { withPrivacyScripts, privacyAnswer } from '../agents/jobs/privacy.js';
import type { Job } from '../jobs/queue.js';

const person = { kind: 'person' as const, id: 'maggie' };
let db: Database;
let tools: ReturnType<typeof createTools>;

const safe: ImageJudgement = { verdict: 'safe', categories: [], reason: 'A chart of model prices.' };
const risky: ImageJudgement = { verdict: 'private', categories: ['message', 'name'], reason: 'A chat where Dana is criticised.' };
const unsure: ImageJudgement = { verdict: 'unsure', categories: ['name'], reason: 'A group chat, Dana is named but nothing is said about her.' };
const image = (n = 1) => ({ path: `2026/12/img${n}.png`, mime: 'image/png', bytes: 10, sha256: `sha${n}` });
const audio = { path: '2026/12/a.m4a', mime: 'audio/mp4', bytes: 10, sha256: 'shaa' };

const jobFor = (kind: string, dumpId: string) => db.prepare('SELECT * FROM jobs WHERE kind=? AND payload_json LIKE ? ORDER BY created_at DESC,rowid DESC').get(kind, `%${dumpId}%`) as Job;
const run = (dumpId: string, check: ((input: { mediaId: string }) => ImageJudgement) | (() => never), kind = 'process_dump') =>
  withImageScripts({ check: check as never }, () => withPrivacyScripts({ jev: () => privacyAnswer() }, () => executeJob(db, tools, jobFor(kind, dumpId))));
const capture = (input: object) => tools.call('captureDump', input, person) as { id: string; attachments: { media_id: string }[] };
const state = (mediaId: string) => (db.prepare('SELECT privacy_state FROM media WHERE id=?').get(mediaId) as { privacy_state: string }).privacy_state;
const mediaOf = (dumpId: string) => (db.prepare("SELECT media_id FROM dump_attachments WHERE dump_id=? AND media_id IS NOT NULL ORDER BY position").all(dumpId) as { media_id: string }[]).map(row => row.media_id);
const dumpStatus = (id: string) => (db.prepare('SELECT status FROM dumps WHERE id=?').get(id) as { status: string }).status;

beforeEach(() => {
  db = createDatabase(); migrate(db);
  db.prepare('INSERT OR IGNORE INTO people(id,name,created_at) VALUES(?,?,?)').run('maggie', 'Maggie', new Date().toISOString());
  tools = createTools(db);
  vi.stubEnv('AGENT_MODE', 'fake'); vi.stubEnv('DAILY_SPEND_CAP_USD', '5');
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Tests must not use the network'); }));
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('new media', () => {
  it('is private until it has been checked, and audio stays private', () => {
    const dump = capture({ text: '', media: [image(), audio] });
    const [picture, voice] = mediaOf(dump.id);
    expect(state(picture!)).toBe('pending');
    expect(state(voice!)).toBe('private');
    expect(publicImages(db, 'maggie')).toEqual([]);
  });
  it('is private when uploaded on its own', () => {
    const stored = tools.call('storeMedia', { ...image(2) }, person) as { id: string };
    expect(state(stored.id)).toBe('pending');
  });
  it('older media is private too', () => {
    db.prepare("INSERT INTO media(id,owner_id,path,mime,bytes,sha256,created_at) VALUES('old','maggie','x.png','image/png',1,'s','2026-01-01')").run();
    expect(state('old')).toBe('unchecked');
    expect(publicImages(db, 'maggie')).toEqual([]);
  });
});

describe('the check', () => {
  it('makes a safe image public and lets the dump be processed', async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => safe);
    const [id] = mediaOf(dump.id);
    expect(state(id!)).toBe('public');
    expect(dumpStatus(dump.id)).toBe('done');
    expect(publicImages(db, 'maggie')).toEqual([id]);
  });
  it('marks a risky image private and still processes the dump without it', async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => risky);
    const [id] = mediaOf(dump.id);
    expect(state(id!)).toBe('private');
    expect(dumpStatus(dump.id)).toBe('done');
    expect(publicImages(db, 'maggie')).toEqual([]);
  });
  it('holds an unsure image for the owner and does not process the dump', async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => unsure);
    const [id] = mediaOf(dump.id);
    expect(state(id!)).toBe('held');
    expect(dumpStatus(dump.id)).not.toBe('done');
    expect(listImageReviews(db)).toMatchObject([{ id: `image:${id}`, mediaId: id, dumpId: dump.id, reason: 'unsure', categories: ['name'] }]);
    expect(publicImages(db, 'maggie')).toEqual([]);
  });
  it('treats a failed check as private and held', async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => { throw new Error('vision model is down'); });
    const [id] = mediaOf(dump.id);
    expect(state(id!)).toBe('held');
    expect(listImageReviews(db)[0]).toMatchObject({ reason: 'check_failed' });
    expect(publicImages(db, 'maggie')).toEqual([]);
    expect(dumpStatus(dump.id)).not.toBe('done');
  });
  it('checks every image in a dump and never reads a second time', async () => {
    const dump = capture({ text: '', media: [image(1), image(2)] });
    const seen: string[] = [];
    await run(dump.id, input => { seen.push(input.mediaId); return seen.length === 1 ? safe : risky; });
    const [first, second] = mediaOf(dump.id);
    expect([state(first!), state(second!)]).toEqual(['public', 'private']);
    await run(dump.id, () => { throw new Error('should not be asked again'); });
    expect(seen).toHaveLength(2);
  });
});

describe('the owner decides', () => {
  const held = async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => unsure);
    return { dump, id: mediaOf(dump.id)[0]! };
  };
  it('can make a held image public, which releases processing', async () => {
    const { dump, id } = await held();
    tools.call('resolveImagePrivacy', { mediaId: id, decision: 'public' }, person);
    expect(state(id)).toBe('public');
    expect(listImageReviews(db)).toEqual([]);
    expect(publicImages(db, 'maggie')).toEqual([id]);
    await run(dump.id, () => { throw new Error('no second check'); });
    expect(dumpStatus(dump.id)).toBe('done');
  });
  it('can keep a held image private', async () => {
    const { dump, id } = await held();
    tools.call('resolveImagePrivacy', { mediaId: id, decision: 'private' }, person);
    expect(state(id)).toBe('private');
    expect(publicImages(db, 'maggie')).toEqual([]);
    await run(dump.id, () => { throw new Error('no second check'); });
    expect(dumpStatus(dump.id)).toBe('done');
  });
  it('can ask for another check', async () => {
    const { dump, id } = await held();
    tools.call('resolveImagePrivacy', { mediaId: id, decision: 'recheck' }, person);
    expect(state(id)).toBe('pending');
    await run(dump.id, () => safe);
    expect(state(id)).toBe('public');
  });
  it('is not something an agent or the MCP token may do', () => {
    expect(() => tools.call('resolveImagePrivacy', { mediaId: 'x', decision: 'public' }, { kind: 'agent', job: 'process_dump', runId: 'r' } as never)).toThrow();
  });
  it('only resolves images that are waiting', () => {
    const dump = capture({ text: '', media: [image()] });
    expect(() => tools.call('resolveImagePrivacy', { mediaId: mediaOf(dump.id)[0], decision: 'public' }, person)).toThrow(/not waiting/);
  });
});

describe('what leaves the owner\'s login', () => {
  it('sends only public images to the processing model', async () => {
    const dump = capture({ text: '', media: [image(1), image(2), image(3)] });
    await run(dump.id, input => (input.mediaId === mediaOf(dump.id)[0] ? safe : input.mediaId === mediaOf(dump.id)[1] ? risky : unsure));
    const attachments = (tools.call('getDump', { id: dump.id }, person) as { attachments: { kind: string; mediaId: string; privacyState: string }[] }).attachments;
    expect(attachments.map(item => item.privacyState)).toEqual(['public', 'private', 'held']);
    expect(modelImages(attachments as never).map(item => item.mediaId)).toEqual([mediaOf(dump.id)[0]]);
    expect(publicImages(db, 'maggie')).toEqual([mediaOf(dump.id)[0]]);
  });
  it('keeps the reason and categories out of every table but the owner-only one', async () => {
    const dump = capture({ text: '', media: [image()] });
    await run(dump.id, () => risky);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND substr(name,1,4) <> '_cf_' AND name NOT IN ('private_originals','privacy_holds','image_checks')").all() as { name: string }[]).map(row => row.name);
    const surface = JSON.stringify(tables.map(name => db.prepare(`SELECT * FROM ${name}`).all()));
    expect(surface).not.toContain('Dana');
    expect(JSON.stringify(buildPublicWorld(db))).not.toContain('img1.png');
  });
});
