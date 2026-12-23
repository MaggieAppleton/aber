import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, migrate, type Database } from '../db/index.js';
import { createTools } from './index.js';
import { saveTranscript } from './dumps.js';
import { executeJob } from '../jobs/handlers.js';
import { buildPublicWorld } from '../export/public-snapshot.js';
import { getWorld, listDumps } from './queries.js';
import { listPrivacyReviews, keepOriginal, readOriginal, cleanExistingText } from './privacy.js';
import { assessText, privacyAnswer, withPrivacyScripts, PRIVACY_THRESHOLDS } from '../agents/jobs/privacy.js';
import { ensureClean } from '../agents/jobs/privacy-gate.js';
import type { Job } from '../jobs/queue.js';

const person = { kind: 'person' as const, id: 'maggie' };
const NAME = 'Dana';
let db: Database;
let tools: ReturnType<typeof createTools>;

const sees = (text: string) => ({ name: text.includes(NAME) ? 0.99 : 0.01 });
const cleaner = (text: string) => ({ cleaned: text.replaceAll(NAME, 'a colleague'), changes: [{ category: 'name' as const, quote: NAME, replacement: 'a colleague' }] });
const scripts = { jev: (request: any) => privacyAnswer(sees(request.state.text)), rewrite: cleaner };
const unsureScripts = { jev: (request: any) => privacyAnswer({ name: request.state.text.includes(NAME) ? 0.5 : 0.01 }), rewrite: cleaner };
const failing = { jev: () => { throw new Error('Jev is down'); } };

const jobFor = (kind: string, dumpId: string) => db.prepare('SELECT * FROM jobs WHERE kind=? AND payload_json LIKE ? ORDER BY created_at DESC,rowid DESC').get(kind, `%${dumpId}%`) as Job;
const run = (kind: string, dumpId: string, with_: any) => withPrivacyScripts(with_, () => executeJob(db, tools, jobFor(kind, dumpId)));
const capture = (text: string, extra: object = {}) => tools.call('captureDump', { text, ...extra }, person) as { id: string };
const dumpRow = (id: string) => db.prepare('SELECT text,privacy_state,status FROM dumps WHERE id=?').get(id) as { text: string; privacy_state: string; status: string };

/** Every readable table except the two owner-only ones. */
function publicSurface(): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND substr(name,1,4) <> '_cf_' AND name NOT IN ('private_originals','privacy_holds')").all() as { name: string }[]).map(row => row.name);
  return JSON.stringify(tables.map(name => db.prepare(`SELECT * FROM ${name}`).all()));
}

beforeEach(() => {
  db = createDatabase(); migrate(db);
  db.prepare('INSERT OR IGNORE INTO people(id,name,created_at) VALUES(?,?,?)').run('maggie', 'Maggie', new Date().toISOString());
  tools = createTools(db);
  vi.stubEnv('AGENT_MODE', 'fake'); vi.stubEnv('DAILY_SPEND_CAP_USD', '5');
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Tests must not use the network'); }));
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('capture', () => {
  it('keeps raw text out of the dump from the moment it is captured', () => {
    const dump = capture(`${NAME} keeps missing deadlines and it is annoying.`);
    expect(dumpRow(dump.id)).toMatchObject({ text: '', privacy_state: 'pending' });
    expect(readOriginal(db, { ownerId: 'maggie', kind: 'dump', id: dump.id })).toContain(NAME);
    expect(publicSurface()).not.toContain(NAME);
  });
  it('lets dumps with no text through', () => {
    expect(dumpRow(capture('', { urls: ['https://example.com/a'] }).id).privacy_state).toBe('clean');
  });
});

describe('two callers at once', () => {
  it('share one check, so the second never finds the original already dropped', async () => {
    const dump = capture(`${NAME} keeps missing deadlines and it is annoying.`, { media: [{ path: 'v.m4a', mime: 'audio/mp4', bytes: 1, sha256: 'x' }] });
    const mediaId = (db.prepare('SELECT media_id FROM dump_attachments WHERE dump_id=?').get(dump.id) as { media_id: string }).media_id;
    saveTranscript(db, { dumpId: dump.id, mediaId, text: `${NAME} said the plan was hopeless.`, provider: 'fake', model: 'm' });
    const results = await withPrivacyScripts(scripts, async () => { const first = ensureClean(db, dump.id); await Promise.resolve(); return Promise.all([first, ensureClean(db, dump.id)]); });
    expect(results).toEqual(['clear', 'clear']);
    expect(dumpRow(dump.id).privacy_state).toBe('cleaned');
  });
});

describe('private name', () => {
  it('is processed only from the cleaned copy, and the original stays private', async () => {
    const dump = capture(`${NAME} keeps missing deadlines and it is annoying. Small models are getting cheaper.`);
    await run('process_dump', dump.id, scripts);
    const row = dumpRow(dump.id);
    expect(row).toMatchObject({ privacy_state: 'cleaned', status: 'done' });
    expect(row.text).toContain('a colleague');
    const signals = db.prepare('SELECT gist FROM signals').all() as { gist: string }[];
    expect(signals.length).toBeGreaterThan(0);
    expect(readOriginal(db, { ownerId: 'maggie', kind: 'dump', id: dump.id })).toContain(NAME);

    expect(publicSurface()).not.toContain(NAME);
    for (const view of [tools.call('getDump', { id: dump.id }, person), listDumps(db), getWorld(db), tools.call('search', { text: 'deadlines', limit: 50 }, person), buildPublicWorld(db as any)]) {
      expect(JSON.stringify(view)).not.toContain(NAME);
    }
    expect((db.prepare('SELECT COUNT(*) n FROM events WHERE dump_id=?').get(dump.id) as { n: number }).n).toBeGreaterThan(1);
  });

  it('leaves clean text exactly as written and drops the stored original', async () => {
    const dump = capture('Small models are getting cheaper.');
    await run('process_dump', dump.id, scripts);
    expect(dumpRow(dump.id)).toMatchObject({ text: 'Small models are getting cheaper.', privacy_state: 'clean' });
    expect(readOriginal(db, { ownerId: 'maggie', kind: 'dump', id: dump.id })).toBeNull();
  });

  it('cleans transcripts before processing, keeping the spoken original', async () => {
    const dump = capture('', { media: [{ path: 'v.m4a', mime: 'audio/mp4', bytes: 1, sha256: 'x' }] });
    const mediaId = (db.prepare('SELECT media_id FROM dump_attachments WHERE dump_id=?').get(dump.id) as { media_id: string }).media_id;
    saveTranscript(db, { dumpId: dump.id, mediaId, text: `${NAME} said the plan was hopeless.`, provider: 'fake', model: 'm' });
    expect(publicSurface()).not.toContain(NAME);
    await run('transcribe', dump.id, scripts);
    await run('process_dump', dump.id, scripts);
    expect(db.prepare('SELECT text,privacy_state FROM transcripts WHERE dump_id=?').get(dump.id)).toEqual({ text: 'a colleague said the plan was hopeless.', privacy_state: 'cleaned' });
    expect(readOriginal(db, { ownerId: 'maggie', kind: 'transcript', id: `${dump.id}:${mediaId}` })).toContain(NAME);
    expect(publicSurface()).not.toContain(NAME);
  });
});

describe('holds', () => {
  it('holds an unsure dump unprocessed and shows both texts in the review', async () => {
    const dump = capture(`${NAME} was a bit slow on the review.`);
    await run('process_dump', dump.id, unsureScripts);
    expect(dumpRow(dump.id)).toMatchObject({ privacy_state: 'held', text: '', status: 'received' });
    expect(db.prepare('SELECT COUNT(*) n FROM signals').get()).toEqual({ n: 0 });
    expect(listPrivacyReviews(db)).toEqual([expect.objectContaining({ dumpId: dump.id, reason: 'unsure', original: expect.stringContaining(NAME), proposed: expect.stringContaining('a colleague') })]);
    expect(() => tools.call('retryDump', { id: dump.id }, person)).toThrow(/Briefing/);
    expect(publicSurface()).not.toContain(NAME);
  });

  it('releases to processing when the proposal is accepted', async () => {
    const dump = capture(`${NAME} was a bit slow on the review.`);
    await run('process_dump', dump.id, unsureScripts);
    tools.call('resolvePrivacy', { kind: 'dump', id: dump.id, decision: 'accept' }, person);
    expect(dumpRow(dump.id)).toMatchObject({ privacy_state: 'cleaned', text: expect.stringContaining('a colleague') });
    await run('process_dump', dump.id, unsureScripts);
    expect(dumpRow(dump.id).status).toBe('done');
    expect(listPrivacyReviews(db)).toEqual([]);
    expect(publicSurface()).not.toContain(NAME);
  });

  it('uses the owner edit instead of the proposal', async () => {
    const dump = capture(`${NAME} was a bit slow on the review.`);
    await run('process_dump', dump.id, unsureScripts);
    tools.call('resolvePrivacy', { kind: 'dump', id: dump.id, decision: 'edit', text: 'The review was slow.' }, person);
    expect(dumpRow(dump.id).text).toBe('The review was slow.');
    expect(publicSurface()).not.toContain(NAME);
  });

  it('publishes the original only when the owner keeps it', async () => {
    const dump = capture(`${NAME} was a bit slow on the review.`);
    await run('process_dump', dump.id, unsureScripts);
    tools.call('resolvePrivacy', { kind: 'dump', id: dump.id, decision: 'keep_original' }, person);
    expect(dumpRow(dump.id)).toMatchObject({ privacy_state: 'approved', text: expect.stringContaining(NAME) });
    await run('process_dump', dump.id, unsureScripts);
    expect(dumpRow(dump.id).status).toBe('done');
  });

  it('only the owner can resolve', () => {
    const dump = capture('x');
    expect(() => tools.call('resolvePrivacy', { kind: 'dump', id: dump.id, decision: 'accept' }, { kind: 'agent', job: 'chat', runId: 'r', dumpId: dump.id })).toThrow();
  });
});

describe('failures', () => {
  it('holds when the decision model fails and never lets the raw text through', async () => {
    const dump = capture(`${NAME} keeps missing deadlines.`);
    await run('process_dump', dump.id, failing);
    expect(dumpRow(dump.id)).toMatchObject({ privacy_state: 'held', text: '' });
    expect(listPrivacyReviews(db)[0]).toMatchObject({ reason: 'check_failed', proposed: null });
    expect(db.prepare('SELECT COUNT(*) n FROM signals').get()).toEqual({ n: 0 });
    expect(publicSurface()).not.toContain(NAME);
  });

  it('holds when the rewrite fails', async () => {
    const dump = capture(`${NAME} keeps missing deadlines.`);
    await run('process_dump', dump.id, { jev: scripts.jev, rewrite: () => { throw new Error('no key'); } });
    expect(listPrivacyReviews(db)[0]).toMatchObject({ reason: 'check_failed', proposed: null });
  });

  it('holds without any API key outside fake mode', async () => {
    vi.stubEnv('AGENT_MODE', 'live'); vi.stubEnv('OPENAI_API_KEY', ''); vi.stubEnv('TYPESAFE_API_KEY', '');
    const outcome = await assessText(db as any, `${NAME} keeps missing deadlines.`);
    expect(outcome).toMatchObject({ verdict: 'unsure', reason: 'check_failed', proposed: null });
  });

  it('can be checked again after a failure', async () => {
    const dump = capture(`${NAME} keeps missing deadlines.`);
    await run('process_dump', dump.id, failing);
    tools.call('resolvePrivacy', { kind: 'dump', id: dump.id, decision: 'recheck' }, person);
    await run('process_dump', dump.id, scripts);
    expect(dumpRow(dump.id)).toMatchObject({ privacy_state: 'cleaned', status: 'done' });
  });

  it('does not trust a rewrite that still looks sensitive', async () => {
    const outcome = await withPrivacyScripts({ jev: () => privacyAnswer({ name: 0.99 }), rewrite: cleaner }, () => assessText(db as any, `${NAME} was rude.`));
    expect(outcome).toMatchObject({ verdict: 'unsure', reason: 'unsure' });
    expect(PRIVACY_THRESHOLDS.afterRewrite).toBeLessThan(PRIVACY_THRESHOLDS.sensitive);
  });
});

describe('calibration', () => {
  it('leaves text alone when the judge sees nothing, without asking for a rewrite', async () => {
    const rewrite = vi.fn(cleaner);
    const outcome = await withPrivacyScripts({ jev: () => privacyAnswer(), rewrite }, () => assessText(db as any, 'Sam suggested we try the budget of $200 a month.'));
    expect(outcome).toEqual({ verdict: 'clean' });
    expect(rewrite).not.toHaveBeenCalled();
  });
});

describe('storage for the redaction cleanup', () => {
  it('keeps the first original and restores it', () => {
    const dump = capture('x');
    db.prepare("UPDATE dumps SET privacy_state='clean',text='Old text with Dana' WHERE id=?").run(dump.id);
    db.prepare('DELETE FROM private_originals').run();
    cleanExistingText(db, { ownerId: 'maggie', kind: 'dump', id: dump.id, dumpId: dump.id, cleaned: 'Old text with a colleague' });
    cleanExistingText(db, { ownerId: 'maggie', kind: 'dump', id: dump.id, dumpId: dump.id, cleaned: 'Second pass' });
    expect(readOriginal(db, { ownerId: 'maggie', kind: 'dump', id: dump.id })).toBe('Old text with Dana');
    expect(keepOriginal(db, { ownerId: 'maggie', kind: 'dump', id: dump.id, text: 'other' })).toBe(false);
    expect(dumpRow(dump.id)).toMatchObject({ text: 'Second pass', privacy_state: 'cleaned' });
  });
});
