import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, migrate } from '../server/src/db/index.js';
import { createTools } from '../server/src/tools/index.js';
import { exportPublicSite } from './export-public.js';

const person = { kind: 'person' as const, id: 'maggie' };
const agent = { kind: 'agent' as const, job: 'process_dump', runId: 'run-1' };
const PRIVATE = ['PRIV-DUMP', 'PRIV-TRANSCRIPT', 'PRIV-DRAFT', 'PRIV-SUGGEST', 'PRIV-BIN', 'PRIV-NOTE', 'PRIV-STANCE', 'PRIV-EVNOTE', 'PRIV-RETIRED', 'PRIV-DISCARDED', 'PRIV-ORPHAN', 'PRIV-LOCAL', 'PRIV-MEDIA', 'PRIV-FETCHED'];
let dataDir: string, outDir: string, root: string;
const dumpIds: string[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'aber-export-test-'));
  dataDir = join(root, 'data'); outDir = join(root, 'out');
  const db = createDatabase(join(dataDir, 'aber.db')); migrate(db);
  const tools = createTools(db);
  db.prepare("INSERT INTO agent_runs(id,job,provider,model,prompt_version,status,started_at) VALUES('run-1','process_dump','fake','fixture','v1','done',?)").run(new Date().toISOString());
  const dump = tools.call('captureDump', { text: 'PRIV-DUMP raw words', urls: ['https://example.org/a'] }, person);
  db.prepare("INSERT INTO media(id,owner_id,path,mime,bytes,sha256,created_at,created_by,updated_at,updated_by) VALUES('m1','maggie','PRIV-MEDIA.webm','audio/webm',1,'x',?,'x',?,'x')").run(new Date().toISOString(), new Date().toISOString());
  db.prepare("INSERT INTO transcripts(dump_id,media_id,text,provider,model,created_at,owner_id,created_by,updated_at,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(dump.id, 'm1', 'PRIV-TRANSCRIPT spoken words', 'p', 'm', new Date().toISOString(), 'maggie', 'x', new Date().toISOString(), 'x');
  dumpIds.push(dump.id);
  const theme = tools.call('writeTheme', { name: 'Published theme' }, person);
  tools.call('createDraftTheme', { name: 'PRIV-DRAFT theme', dumpId: dump.id }, agent);
  const theory = tools.call('writeTheory', { claim: 'Published theory', body: 'Published body', tripwire: 'Published tripwire', themes: [theme.id], confidence: 4, note: 'PRIV-STANCE note' }, person);
  tools.call('createDraftTheory', { claim: 'PRIV-DRAFT theory', dumpId: dump.id }, agent);
  const retired = tools.call('writeTheory', { claim: 'PRIV-RETIRED theory', themes: [theme.id] }, person);
  tools.call('retireTheory', { id: retired.id, reason: 'disproven' }, person);
  const signal = tools.call('createSignal', { dumpId: dump.id, gist: 'Published gist', note: 'PRIV-NOTE', sources: [{ url: 'https://example.org/a', title: 'Article' }], fetched: { text: 'PRIV-FETCHED' } }, agent);
  tools.call('fileSignal', { signalId: signal.id, themeId: theme.id }, person);
  tools.call('linkEvidence', { theoryId: theory.id, signalId: signal.id, stance: 'supports', note: 'PRIV-EVNOTE' }, person);
  const discarded = tools.call('createSignal', { dumpId: dump.id, gist: 'PRIV-DISCARDED gist', sources: [{ url: 'https://example.org/b' }] }, agent);
  tools.call('linkEvidence', { theoryId: theory.id, signalId: discarded.id, stance: 'supports', note: '' }, person);
  tools.call('discardSignal', { id: discarded.id }, person);
  const orphan = tools.call('createSignal', { dumpId: dump.id, gist: 'PRIV-ORPHAN gist', sources: [{ url: 'https://example.org/c' }] }, agent);
  tools.call('fileSignal', { signalId: orphan.id, themeId: theme.id }, person);
  const other = tools.call('captureDump', { text: 'PRIV-BIN dump' }, person);
  const binned = tools.call('createSignal', { dumpId: other.id, gist: 'PRIV-BIN gist', sources: [{ ownObservation: true }] }, agent);
  tools.call('linkEvidence', { theoryId: theory.id, signalId: binned.id, stance: 'supports', note: '' }, person);
  dumpIds.push(other.id);
  tools.call('deleteDump', { id: other.id }, person);
  tools.call('proposeEvidence', { theoryId: theory.id, signalId: signal.id, stance: 'undermines', note: 'PRIV-SUGGEST evidence', reasoning: 'PRIV-SUGGEST reason' }, agent);
  tools.call('writePrototype', { name: 'Published prototype', body: 'Prototype body', theories: [theory.id], links: [{ url: 'https://example.org/proto', label: 'Demo' }, { url: 'http://localhost:3000/PRIV-LOCAL' }] }, person);
  tools.call('createDraftPrototype', { name: 'PRIV-DRAFT prototype', dumpId: dump.id }, agent);
  db.close();
  await exportPublicSite({ dataDir, outDir });
}, 180_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const files = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path]; });

it('publishes themes, theories, supporting signals and prototypes', () => {
  const world = JSON.parse(readFileSync(join(outDir, 'world.json'), 'utf8'));
  expect(world.themes.map((t: any) => t.name)).toEqual(['Published theme']);
  expect(world.theories.map((t: any) => t.claim)).toEqual(['Published theory']);
  expect(world.theories[0]).toMatchObject({ body: 'Published body', tripwire: 'Published tripwire', confidence: 4 });
  expect(world.signals.map((s: any) => s.gist)).toEqual(['Published gist']);
  expect(world.signals[0].evidence).toHaveLength(1);
  expect(world.prototypes.map((p: any) => p.name)).toEqual(['Published prototype']);
  expect(world.prototypes[0].links).toEqual([{ url: 'https://example.org/proto', title: 'Demo' }]);
  expect(world.dumps).toEqual([]);
  expect(world.suggestions).toEqual([]);
});

it('leaves every private marker, dump id and local path out of every built file', () => {
  const built = files(outDir);
  expect(built.some(f => f.endsWith('index.html'))).toBe(true);
  expect(dumpIds).toHaveLength(2);
  for (const file of built) {
    const text = readFileSync(file, 'latin1');
    for (const marker of PRIVATE) expect(text, `${marker} in ${file}`).not.toContain(marker);
    expect(text, file).not.toContain(root);
    for (const id of dumpIds) expect(text, `dump id in ${file}`).not.toContain(id);
  }
  expect(built.some(f => /\.(db|sqlite|mp3|m4a|wav|webm)$/.test(f))).toBe(false);
});

it('has no remote origins in the page', () => {
  const html = readFileSync(join(outDir, 'index.html'), 'utf8');
  expect(html).not.toMatch(/(?:src|href)="https?:/);
  expect(html).toContain("connect-src 'self'");
});
