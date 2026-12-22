import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createDatabase, migrate } from '../server/src/db/index.js';
import { importNextNotes } from './import-next-notes.js';

// Everything here is synthetic; the real export never enters the repo.
let dir: string, data: string, exportPath: string;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const fixture = (root = '/x') => ({
  dumps: [
    { id: 'd1', text: 'Exact  text — with “quotes”\nand a line?', capturedAt: '2025-03-04T05:06:07Z', origin: 'note', originRef: 'note/1', media: [{ path: 'a.png', kind: 'image' }, { path: 'clip.webm', kind: 'video' }] },
    { id: 'd2', text: 'said to agent', capturedAt: '2025-04-01T00:00:00Z', origin: 'said-to-agent', originRef: 'chat/9' },
    { id: 'd3', text: 'no date dump' },
  ],
  signals: [
    { id: 's1', gist: 'First', note: 'n', createdAt: '2025-03-05T00:00:00Z', dumpIds: ['d1'], themes: ['Alpha'], sources: [{ url: 'https://example.com/a?utm_source=x', title: 'T', author: 'A', publishedAt: '2024-01-01' }] },
    { id: 's2', gist: 'Second', note: '', createdAt: '2025-04-02T00:00:00Z', dumpIds: ['d2', 'missing'], themes: [], sources: [{ ownObservation: true }] },
    { id: 's3', gist: 'No date', dumpIds: ['d2'], themes: [], sources: [] },
  ],
  themes: [{ name: 'Alpha' }, { name: 'Beta' }],
  theories: [
    { id: 't1', claim: 'Claim one', body: 'b', createdAt: '2025-05-01T00:00:00Z', status: 'draft', authorship: 'rephrased', themes: ['Beta'], horizon: 2030, tripwire: 'if X', standing: 'core', confidence: [{ level: 4, note: 'n', at: '2025-05-02T00:00:00Z' }, { level: 9, at: '2025-05-03T00:00:00Z' }, { level: 3 }], follows: [], rivals: ['t2'] },
    { id: 't2', claim: 'Claim two', createdAt: '2025-05-01T00:00:00Z', status: 'held', authorship: 'mine', themes: [], horizon: null, tripwire: '', standing: 'side', confidence: [], follows: ['t1'], rivals: [] },
    { id: 't4', claim: 'An agent hypothesis', createdAt: '2025-06-01T00:00:00Z', status: 'draft', authorship: 'agent', themes: [], tripwire: 'watch', standing: 'agent-drafted', confidence: [], follows: ['t1'], rivals: [] },
    { id: 't3', claim: 'Bad authorship', createdAt: '2025-05-01T00:00:00Z', status: 'held', authorship: 'robot', standing: 'side' },
  ],
  evidence: [
    { signalId: 's1', theoryId: 't1', stance: 'supports', note: 'because' },
    { signalId: 's2', theoryId: 't2', stance: 'undermines', note: '' },
    { signalId: 's2', theoryId: 't1', stance: 'maybe', note: '' },
    { signalId: 's1', theoryId: 'tX', stance: 'supports', note: '' },
  ],
  unmapped: [
    { item: 't4', why: "Lead's hypothesis, not agreed by Maggie; extra to the 14 theses; 'follows' t1 only records which note it sits in" },
    { item: `${root}/src/b.png`, why: 'belongs to signal s1' },
    { item: `${root}/src/shot.png`, why: 'screenshot attached to dump d2 (temporary folder: copy it if wanted)' },
    { item: `${root}/src/lib.png`, why: 'vault media not embedded by any signal or thesis (reference library)' },
  ],
});
const rows = (db: any, sql: string, ...p: any[]) => db.prepare(sql).all(...p);
const counts = (path: string) => { const db = createDatabase(path); try { return Object.fromEntries(['dumps', 'signals', 'theories', 'themes', 'evidence', 'stances', 'jobs', 'agent_runs', 'media', 'dump_attachments', 'events'].map(t => [t, (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as any).n])); } finally { db.close(); } };
const base = () => ({ exportPath, dataDir: data, logDir: resolve(dir, 'logs'), now: () => new Date('2026-12-01T10:00:00Z') });

beforeEach(async () => {
  dir = await mkdtemp(resolve(tmpdir(), 'nn-import-'));
  data = resolve(dir, 'copy'); await mkdir(resolve(data, 'media'), { recursive: true });
  const db = createDatabase(resolve(data, 'aber.db')); migrate(db); db.close();
  await mkdir(resolve(dir, 'src'));
  exportPath = resolve(dir, 'src', 'export.json');
  await writeFile(exportPath, JSON.stringify(fixture(dir)));
  await writeFile(resolve(dir, 'src', 'a.png'), png);
  for (const n of ['b.png', 'shot.png', 'lib.png']) await writeFile(resolve(dir, 'src', n), Buffer.concat([png, Buffer.from(n)]));
  await writeFile(resolve(dir, 'src', 'clip.webm'), Buffer.from('webm-bytes'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('import-next-notes', () => {
  it('keeps exact text and original dates, and lists derived dates', async () => {
    const report = await importNextNotes(base());
    const db = createDatabase(resolve(data, 'aber.db'));
    const d1 = db.prepare("SELECT * FROM dumps WHERE id='nn-d1'").get() as any;
    expect(d1.text).toBe(fixture().dumps[0].text);
    expect(d1.captured_at).toBe('2025-03-04T05:06:07.000Z');
    expect(d1.status).toBe('done');
    expect((db.prepare("SELECT captured_at FROM dumps WHERE id='nn-d3'").get() as any).captured_at).toBe('2026-12-01T10:00:00.000Z');
    expect((db.prepare("SELECT created_at FROM signals WHERE id='nn-s3'").get() as any).created_at).toBe('2025-04-01T00:00:00.000Z');
    expect((db.prepare("SELECT created_at FROM signals WHERE id='nn-s1'").get() as any).created_at).toBe('2025-03-05T00:00:00.000Z');
    expect((db.prepare("SELECT at FROM stances WHERE theory_id='nn-t1'").get() as any).at).toBe('2025-05-02T00:00:00.000Z');
    expect(report.derivedDates.map(d => `${d.type}:${d.id}`)).toEqual(expect.arrayContaining(['dump:d3', 'signal:s3']));
    expect((db.prepare("SELECT published_at FROM signal_sources WHERE signal_id='nn-s1'").get() as any).published_at).toBe('2024-01-01');
    db.close();
  });

  it('never invents values: invalid stance, authorship, confidence and absent sources stay absent', async () => {
    const report = await importNextNotes(base());
    const db = createDatabase(resolve(data, 'aber.db'));
    expect(rows(db, "SELECT id FROM theories WHERE id='nn-t3'")).toEqual([]);
    expect(rows(db, 'SELECT * FROM stances WHERE theory_id=?', 'nn-t4')).toEqual([]);
    expect(rows(db, 'SELECT confidence FROM stances ORDER BY at').map((r: any) => r.confidence)).toEqual([4]);
    expect(rows(db, "SELECT * FROM signal_sources WHERE signal_id='nn-s3'")).toEqual([]);
    expect(rows(db, 'SELECT signal_id,theory_id,stance FROM evidence ORDER BY signal_id,theory_id')).toEqual([
      { signal_id: 'nn-s1', theory_id: 'nn-t1', stance: 'supports' }, { signal_id: 'nn-s2', theory_id: 'nn-t2', stance: 'undermines' }]);
    expect(report.skipped.map(s => s.reason).join('|')).toMatch(/authorship.*invalid|stance missing or invalid/);
    db.close();
  });

  it('holds every theory by default, keeps authorship, and writes versions and a tripwire version without queuing anything', async () => {
    const before = counts(resolve(data, 'aber.db'));
    await importNextNotes(base());
    const db = createDatabase(resolve(data, 'aber.db'));
    expect(rows(db, "SELECT id,status,authorship,tripwire_version FROM theories ORDER BY id")).toEqual([
      { id: 'nn-t1', status: 'held', authorship: 'rephrased', tripwire_version: 1 }, { id: 'nn-t2', status: 'held', authorship: 'mine', tripwire_version: 0 },
      { id: 'nn-t4', status: 'draft', authorship: 'agent', tripwire_version: 1 }]);
    expect(rows(db, 'SELECT theory_id FROM theory_versions').length).toBe(3);
    expect(rows(db, 'SELECT theory_id,from_id FROM follows')).toEqual([{ theory_id: 'nn-t2', from_id: 'nn-t1' }]);
    expect(rows(db, 'SELECT * FROM rivals').length).toBe(1);
    db.close();
    const after = counts(resolve(data, 'aber.db'));
    expect(after.jobs).toBe(before.jobs); expect(after.agent_runs).toBe(before.agent_runs);
  });

  it('does not make imported items new in the Briefing', async () => {
    await importNextNotes(base());
    const db = createDatabase(resolve(data, 'aber.db'));
    for (const t of ['signals', 'theories', 'themes']) expect(rows(db, `SELECT id FROM ${t} WHERE seen_at IS NULL`)).toEqual([]);
    db.close();
  });

  it('filters theories by id and standing, and evidence follows the selection', async () => {
    const report = await importNextNotes({ ...base(), standing: ['side'], theoryIds: ['t2'] });
    const db = createDatabase(resolve(data, 'aber.db'));
    expect(rows(db, 'SELECT id FROM theories').map((r: any) => r.id)).toEqual(['nn-t2']);
    expect(rows(db, 'SELECT theory_id FROM evidence')).toEqual([{ theory_id: 'nn-t2' }]);
    expect(rows(db, 'SELECT * FROM follows')).toEqual([]);
    expect(report.dropped.some(d => /follows link to t1 dropped/.test(d.reason))).toBe(true);
    db.close();
  });

  it('is safe to re-run', async () => {
    await importNextNotes(base());
    const first = counts(resolve(data, 'aber.db'));
    const second = await importNextNotes(base());
    expect(counts(resolve(data, 'aber.db'))).toEqual({ ...first, events: first.events });
    expect(second.counts.dump.imported).toBe(0);
    expect(second.counts.dump.alreadyThere).toBe(3);
    expect(second.counts.theory.alreadyThere).toBe(3);
    expect(second.counts.signal.alreadyThere).toBe(3);
  });

  it('copies images into the media store attached to the right dump, and holds video as a file', async () => {
    const report = await importNextNotes(base());
    const db = createDatabase(resolve(data, 'aber.db'));
    const atts = rows(db, "SELECT a.kind,a.dump_id,m.mime,m.path FROM dump_attachments a JOIN media m ON m.id=a.media_id ORDER BY a.position");
    expect(atts.map((a: any) => [a.kind, a.dump_id, a.mime]).sort()).toEqual([['file', 'nn-d1', 'video/webm'], ['image', 'nn-d1', 'image/png'], ['image', 'nn-d1', 'image/png'], ['image', 'nn-d2', 'image/png']]);
    for (const a of atts) expect(readFileSync(resolve(data, 'media', (a as any).path)).length).toBeGreaterThan(0);
    expect(report.counts.media.imported).toBe(4);
    expect(report.unholdable.some(u => /reference library/.test(u.reason))).toBe(true);
    expect(report.mismatches.join(' ')).toMatch(/media is not on dumps or signals/);
    db.close();
  });

  it('can leave videos out and lists them', async () => {
    const report = await importNextNotes({ ...base(), videos: 'skip' });
    expect(report.unholdable.some(u => /video left out/.test(u.reason))).toBe(true);
    expect(report.counts.media.imported).toBe(3);
  });

  it('dry run writes nothing to the database or media store', async () => {
    const before = counts(resolve(data, 'aber.db'));
    const report = await importNextNotes({ ...base(), dryRun: true });
    expect(counts(resolve(data, 'aber.db'))).toEqual(before);
    expect(report.counts.dump.imported).toBe(3);
    expect(report.counts.theory.imported).toBe(3);
    expect(await readdir(resolve(data, 'media'))).toEqual([]);
  });

  it('refuses ~/aber-data without the flag and never writes outside the target and log directory', async () => {
    await expect(importNextNotes({ ...base(), dataDir: resolve(homedir(), 'aber-data') })).rejects.toThrow(/Refusing|No aber.db/);
    const before = await readdir(dir);
    await importNextNotes(base());
    expect((await readdir(dir)).sort()).toEqual([...before, 'logs'].sort());
    expect(readFileSync(exportPath, 'utf8')).toBe(JSON.stringify(fixture(dir)));
    expect(existsSync(resolve(dir, 'logs'))).toBe(true);
  });

  it('lists privacy-flagged items, imports them by default and excludes them on request', async () => {
    const flags = resolve(dir, 'src', 'privacy-flags.json');
    await writeFile(flags, JSON.stringify([{ id: 's1', kind: 'signal', private: true, reason: 'personal' }, { id: 't2', kind: 'theory', private: true }, { id: 'd2', kind: 'dump', private: true }, { id: 's2', kind: 'signal', private: false }]));
    const report = await importNextNotes({ ...base(), privacyPath: flags });
    expect(report.privacy.map(p => [p.id, p.type, p.imported, p.publicIfImported])).toEqual([['s1', 'signal', true, true], ['t2', 'theory', true, true], ['d2', 'dump', true, false]]);
    const again = resolve(dir, 'copy2'); await mkdir(resolve(again, 'media'), { recursive: true });
    const db = createDatabase(resolve(again, 'aber.db')); migrate(db); db.close();
    const excluded = await importNextNotes({ ...base(), dataDir: again, privacyPath: flags, excludePrivate: true });
    expect(excluded.privacy.every(p => !p.imported)).toBe(true);
    const copy = createDatabase(resolve(again, 'aber.db'));
    expect(rows(copy, 'SELECT id FROM theories').map((r: any) => r.id)).toEqual(['nn-t1', 'nn-t4']);
    expect(rows(copy, "SELECT id FROM signals WHERE id='nn-s1'")).toEqual([]);
    copy.close();
  });

  it('is one transaction: a failure leaves nothing behind and removes copied media', async () => {
    const f = fixture(dir); (f.signals as any[]).push({ id: 's4', gist: 'x', createdAt: '2025-01-01T00:00:00Z', themes: [], sources: [], dumpIds: [] });
    await writeFile(exportPath, JSON.stringify(f));
    const db = createDatabase(resolve(data, 'aber.db'));
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON evidence BEGIN SELECT RAISE(ABORT,'boom'); END");
    db.close();
    const before = counts(resolve(data, 'aber.db'));
    await expect(importNextNotes(base())).rejects.toThrow(/boom/);
    expect(counts(resolve(data, 'aber.db'))).toEqual(before);
    const left = (await readdir(resolve(data, 'media'), { recursive: true })).filter(f => /\.(png|webm)$/.test(f));
    expect(left).toEqual([]);
  });

  it('refuses a target with pending migrations', async () => {
    const db = createDatabase(resolve(data, 'aber.db')); db.exec("DELETE FROM schema_migrations WHERE id LIKE '0003%'"); db.close();
    await expect(importNextNotes(base())).rejects.toThrow(/missing migrations/);
  });
});
