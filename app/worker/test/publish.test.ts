import { env, runInDurableObject, createScheduledController } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import type { AberDO } from '../src/durable-object.js';
import type { Env } from '../src/env.js';

const bindings = env as unknown as Env;
const person = { kind: 'person' as const, id: 'maggie' };
const agent = { kind: 'agent' as const, job: 'process_dump', runId: 'run-1' };
const PRIVATE = ['PRIV-DUMP', 'PRIV-TRANSCRIPT', 'PRIV-DRAFT', 'PRIV-SUGGEST', 'PRIV-BIN', 'PRIV-NOTE', 'PRIV-STANCE', 'PRIV-EVNOTE', 'PRIV-RETIRED', 'PRIV-DISCARDED', 'PRIV-ORPHAN', 'PRIV-LOCAL', 'PRIV-MEDIA', 'PRIV-FETCHED', 'PRIV-ORIGINAL'];
const fresh = () => bindings.ABER.get(bindings.ABER.idFromName(`publish-${crypto.randomUUID()}`));
type Stub = ReturnType<typeof fresh>;
const inDo = <T>(stub: Stub, fn: (instance: AberDO) => T | Promise<T>) => runInDurableObject(stub, fn);
const published = async () => { const object = await bindings.PUBLIC_SITE!.get('world.json'); return object ? await object.text() : null; };
const clearBucket = async () => { for (const { key } of (await bindings.PUBLIC_SITE!.list()).objects) await bindings.PUBLIC_SITE!.delete(key); };

/** The same cast of published and private things as scripts/export-public.test.ts, made inside a Worker Durable Object. */
function seed(instance: AberDO) {
  const { db, tools } = instance;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO agent_runs(id,job,provider,model,prompt_version,status,started_at) VALUES('run-1','process_dump','fake','fixture','v1','done',?)").run(now);
  const dump = tools.call('captureDump', { text: 'PRIV-DUMP raw words', urls: ['https://example.org/a'] }, person);
  db.prepare("INSERT INTO media(id,owner_id,path,mime,bytes,sha256,created_at,created_by,updated_at,updated_by) VALUES('m1','maggie','PRIV-MEDIA.webm','audio/webm',1,'x',?,'x',?,'x')").run(now, now);
  db.prepare('INSERT INTO transcripts(dump_id,media_id,text,provider,model,created_at,owner_id,created_by,updated_at,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)').run(dump.id, 'm1', 'PRIV-TRANSCRIPT spoken words', 'p', 'm', now, 'maggie', 'x', now, 'x');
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
  tools.call('deleteDump', { id: other.id }, person);
  tools.call('proposeEvidence', { theoryId: theory.id, signalId: signal.id, stance: 'undermines', note: 'PRIV-SUGGEST evidence', reasoning: 'PRIV-SUGGEST reason' }, agent);
  tools.call('writePrototype', { name: 'Published prototype', body: 'Prototype body', theories: [theory.id], links: [{ url: 'https://example.org/proto', label: 'Demo' }, { url: 'http://localhost:3000/PRIV-LOCAL' }] }, person);
  tools.call('createDraftPrototype', { name: 'PRIV-DRAFT prototype', dumpId: dump.id }, agent);
  db.prepare("INSERT INTO private_originals(owner_id,object_kind,object_id,field,text,created_at,created_by) VALUES('maggie','dump',?,'extra','PRIV-ORIGINAL words nobody may see',?,'x')").run(dump.id, now);
  return { dumpIds: [dump.id, other.id], theoryId: theory.id };
}

describe('publishing from the Durable Object', () => {
  it('writes only the allowlisted world, with no private marker, dump id, media path or private original', async () => {
    await clearBucket();
    const stub = fresh();
    const { dumpIds } = await inDo(stub, seed);
    const result = await inDo(stub, instance => instance.publishNow());
    expect(result).toMatchObject({ ok: true, themes: 1, theories: 1, signals: 1, prototypes: 1 });
    const text = (await published())!;
    expect(text).toBeTruthy();
    for (const marker of PRIVATE) expect(text, marker).not.toContain(marker);
    for (const id of dumpIds) expect(text, 'dump id').not.toContain(id);
    const world = JSON.parse(text);
    expect(world.themes.map((t: any) => t.name)).toEqual(['Published theme']);
    expect(world.theories.map((t: any) => t.claim)).toEqual(['Published theory']);
    expect(world.signals.map((s: any) => s.gist)).toEqual(['Published gist']);
    expect(world.prototypes[0].links).toEqual([{ url: 'https://example.org/proto', title: 'Demo' }]);
    expect(world.dumps).toEqual([]);
    expect((await bindings.PUBLIC_SITE!.list()).objects.map(o => o.key)).toEqual(['world.json']);
  });

  it('keeps the last good copy when there is nothing to publish, when the export fails, or when private text got in', async () => {
    await clearBucket();
    const stub = fresh();
    await bindings.PUBLIC_SITE!.put('world.json', 'LAST-GOOD');
    expect(await inDo(stub, instance => instance.publishNow())).toMatchObject({ ok: false });
    expect(await published()).toBe('LAST-GOOD');

    const { theoryId } = await inDo(stub, seed);
    await inDo(stub, instance => { instance.testHooks = { beforePublish: () => { throw new Error('export broke'); } }; });
    expect(await inDo(stub, instance => instance.publishNow())).toMatchObject({ ok: false, reason: 'export broke' });
    expect(await published()).toBe('LAST-GOOD');

    await inDo(stub, instance => { instance.testHooks = {}; instance.db.prepare("UPDATE theories SET body='see PRIV-ORIGINAL words nobody may see' WHERE id=?").run(theoryId); });
    const leaked = await inDo(stub, instance => instance.publishNow());
    expect(leaked).toMatchObject({ ok: false });
    expect((leaked as any).reason).toMatch(/private original/);
    expect(await published()).toBe('LAST-GOOD');
  });

  it('the nightly cron publishes only after publishing has been switched on, and takedown removes the copy and stops it', async () => {
    await clearBucket();
    const stub = fresh();
    await inDo(stub, seed);
    const nightly = async () => {
      // The scheduled handler always addresses the 'maggie' object, so run the same step against this one.
      return inDo(stub, instance => instance.publishNightly());
    };
    expect(await nightly()).toMatchObject({ ok: false, skipped: true });
    expect(await published()).toBeNull();
    expect(await inDo(stub, instance => instance.publishSwitch(true))).toMatchObject({ ok: true });
    expect(await published()).toContain('Published theme');
    await bindings.PUBLIC_SITE!.delete('world.json');
    expect(await nightly()).toMatchObject({ ok: true });
    expect(await published()).toContain('Published theme');
    await inDo(stub, instance => instance.publishSwitch(false));
    expect(await published()).toBeNull();
    expect(await nightly()).toMatchObject({ ok: false, skipped: true });
    expect(await published()).toBeNull();
    expect(await inDo(stub, instance => instance.publishStatus())).toMatchObject({ enabled: false, published: false });
  });

  it('the scheduled handler runs the publish cron and never lets it break the backup cron', async () => {
    // Publishing is off for the real 'maggie' object, so this must skip quietly and not throw.
    await worker.scheduled(createScheduledController({ cron: '47 3 * * *', scheduledTime: Date.now() }), bindings);
    expect(await published()).toBeNull();
  });

  it('the admin routes need the admin token', async () => {
    const call = (method: string, token?: string) => worker.fetch(new Request('http://aber.example.test/api/admin/publish', { method, headers: token ? { authorization: `Bearer ${token}` } : {} }), bindings);
    expect((await call('GET')).status).toBe(401);
    expect((await call('POST', 'wrong-token-wrong-token-wrong-token-1')).status).toBe(401);
    expect((await call('GET', 'test-admin-token-0000000000000000005')).status).toBe(200);
  });
});
