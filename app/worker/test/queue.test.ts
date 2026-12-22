import { env, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import type { AberDO } from '../src/durable-object.js';
import { recoverStaleJobs } from '../../server/src/jobs/runner.js';
import { nextWake, STALE_AFTER_MS } from '../src/scheduler.js';
import type { Env } from '../src/env.js';

const bindings = env as unknown as Env;
const fresh = () => bindings.ABER.get(bindings.ABER.idFromName(`queue-${crypto.randomUUID()}`));
type Stub = ReturnType<typeof fresh>;
const post = (stub: Stub, path: string, body: unknown) => stub.fetch(`http://do${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const inDo = <T>(stub: Stub, fn: (instance: AberDO, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub, fn);
const rows = (stub: Stub, sql: string, ...args: unknown[]) => inDo(stub, instance => instance.db.prepare(sql).all(...args) as Record<string, any>[]);
const alarmAt = (stub: Stub) => inDo(stub, async (instance, state) => { await instance.settled(); return state.storage.getAlarm(); });

async function capture(stub: Stub, text: string) {
  const res = await post(stub, '/api/dumps', { text });
  expect(res.status).toBe(201);
  return (await res.json() as { id: string }).id;
}
const dumpStatus = async (stub: Stub, id: string) => (await rows(stub, 'SELECT status,error FROM dumps WHERE id=?', id))[0]!;

// Alarms fire by themselves in workerd, as in production, so tests wait for the queue to go quiet rather than race it.
async function waitFor(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 15)); }
  throw new Error(`Timed out waiting for ${what}`);
}
const quiet = (stub: Stub) => waitFor(async () => {
  const [busy] = await rows(stub, "SELECT COUNT(*) AS n FROM jobs WHERE status='running' OR (status='queued' AND run_after<=?)", new Date().toISOString());
  return busy!.n === 0;
}, 'the queue to go quiet');
const shifted = (ms: number) => () => new Date(Date.now() + ms);
const failing = (kind: string, times = Infinity) => (instance: AberDO) => {
  let left = times;
  instance.testHooks = { beforeJob: job => { if (job.kind === kind && left-- > 0) throw new Error('model unavailable'); } };
};

describe('job queue on alarms', () => {
  it('a capture wakes the queue, which processes the dump, files its signal, and runs the follow-up jobs', async () => {
    const stub = fresh();
    const theme = await (await post(stub, '/api/tools/writeTheme', { name: 'Otters' })).json() as { id: string };
    const id = await capture(stub, 'Otters hold hands while they sleep so they do not drift apart.');
    await waitFor(async () => (await dumpStatus(stub, id)).status === 'done', 'the dump to be processed');
    await quiet(stub);

    const signals = await rows(stub, 'SELECT id,gist FROM signals');
    expect(signals).toHaveLength(1);
    expect(await rows(stub, 'SELECT 1 FROM signal_themes WHERE theme_id=? AND signal_id=?', theme.id, signals[0]!.id)).toHaveLength(1);
    const jobs = await rows(stub, 'SELECT kind,status FROM jobs');
    expect(jobs.map(job => job.kind).sort()).toEqual(['link_evidence', 'process_dump', 'purge_bin', 'tripwire']);
    expect(jobs.every(job => job.status === 'done')).toBe(true);
    // Nothing is due, so the next wake is the next UTC midnight (the daily purge), not a poll.
    await waitFor(async () => ((await alarmAt(stub)) ?? 0) > Date.now() + 60_000, 'the alarm to rest until midnight');
  });

  it('retries a failed job with the queue backoff, keeps the dump processing, then succeeds', async () => {
    const stub = fresh();
    await post(stub, '/api/tools/writeTheme', { name: 'Otters' });
    await inDo(stub, failing('process_dump', 1));
    const id = await capture(stub, 'Otters hold hands while they sleep so they do not drift apart.');
    await waitFor(async () => (await rows(stub, "SELECT 1 FROM jobs WHERE kind='process_dump' AND attempts=1 AND status='queued'")).length === 1, 'the first attempt to fail');
    const [job] = await rows(stub, "SELECT run_after,error FROM jobs WHERE kind='process_dump'");
    expect(job!.error).toContain('model unavailable');
    expect(await dumpStatus(stub, id)).toMatchObject({ status: 'processing', error: expect.stringContaining('model unavailable') });
    // The queue armed the alarm for the retry, 30 seconds out.
    expect(await alarmAt(stub)).toBe(Date.parse(job!.run_after));
    expect(Date.parse(job!.run_after) - Date.now()).toBeGreaterThan(20_000);

    await inDo(stub, instance => { instance.testHooks.now = shifted(31_000); });
    await runDurableObjectAlarm(stub);
    expect((await rows(stub, "SELECT status,attempts FROM jobs WHERE kind='process_dump'"))[0]).toMatchObject({ status: 'done', attempts: 2 });
    expect((await dumpStatus(stub, id)).status).toBe('done');
  });

  it('gives up after three attempts and marks the dump failed', async () => {
    const stub = fresh();
    await inDo(stub, failing('process_dump'));
    const id = await capture(stub, 'A note that always fails to process.');
    await waitFor(async () => (await rows(stub, "SELECT 1 FROM jobs WHERE kind='process_dump' AND attempts=1 AND status='queued'")).length === 1, 'the first attempt to fail');
    for (const offset of [31_000, 400_000]) {
      await inDo(stub, instance => { instance.testHooks.now = shifted(offset); });
      await runDurableObjectAlarm(stub);
    }
    expect((await rows(stub, "SELECT status,attempts FROM jobs WHERE kind='process_dump'"))[0]).toMatchObject({ status: 'failed', attempts: 3 });
    expect(await dumpStatus(stub, id)).toMatchObject({ status: 'failed' });
  });

  it('recovers a job orphaned by a dead isolate and runs it again', async () => {
    const stub = fresh();
    await inDo(stub, instance => {
      instance.db.prepare("INSERT INTO jobs (id,kind,payload_json,status,attempts,run_after,locked_at,created_at) VALUES ('orphan','purge_bin','{}','running',1,?,?,?)")
        .run(new Date().toISOString(), new Date(Date.now() - STALE_AFTER_MS - 5000).toISOString(), new Date().toISOString());
    });
    await runDurableObjectAlarm(stub);
    expect((await rows(stub, "SELECT status,attempts,error FROM jobs WHERE id='orphan'"))[0]).toMatchObject({ status: 'done', attempts: 2, error: null });
  });

  it('can re-queue a freshly locked job at once, which a Durable Object restart relies on', async () => {
    const stub = fresh();
    await inDo(stub, instance => {
      instance.db.prepare("INSERT INTO jobs (id,kind,payload_json,status,attempts,run_after,locked_at,created_at) VALUES ('mid-flight','purge_bin','{}','running',1,?,?,?)")
        .run(new Date().toISOString(), new Date(Date.now() - 5).toISOString(), new Date().toISOString());
      expect(recoverStaleJobs(instance.db as never, { staleAfterMs: 600_000 })).toBe(0);
      expect(recoverStaleJobs(instance.db as never, { staleAfterMs: 0 })).toBe(1);
      expect(instance.db.prepare("SELECT status,attempts FROM jobs WHERE id='mid-flight'").get()).toMatchObject({ status: 'queued', attempts: 1 });
    });
  });

  it('purges bin items past retention on the daily alarm', async () => {
    const stub = fresh();
    const id = await capture(stub, 'A note to bin and forget.');
    await waitFor(async () => (await dumpStatus(stub, id)).status === 'done', 'the dump to be processed');
    await quiet(stub);
    await post(stub, '/api/tools/deleteDump', { id });
    await inDo(stub, instance => { instance.db.prepare('UPDATE dumps SET purge_after=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), id); });
    // The purge job is deduped per UTC day, so the next day is what makes a new one.
    await inDo(stub, instance => { instance.testHooks.now = shifted(86_400_000 + 1000); });
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, 'SELECT 1 FROM dumps WHERE id=?', id)).toHaveLength(0);
  });

  it('postpones work to tomorrow when the daily spend cap is reached, keeping the dump processing', async () => {
    const stub = fresh();
    await inDo(stub, instance => {
      instance.db.prepare("INSERT INTO agent_runs (id,job,attempt,provider,model,prompt_version,status,started_at,trace_json,cost_usd) VALUES ('spent','process_dump',1,'openai','m','v','done',?,'[]',6)").run(new Date().toISOString());
    });
    const id = await capture(stub, 'Otters hold hands while they sleep so they do not drift apart.');
    const now = new Date();
    const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    await waitFor(async () => (await rows(stub, "SELECT 1 FROM jobs WHERE kind='process_dump' AND run_after=?", tomorrow.toISOString())).length === 1, 'the job to be postponed');
    expect((await rows(stub, "SELECT status,attempts,error FROM jobs WHERE kind='process_dump'"))[0]).toMatchObject({ status: 'queued', attempts: 0, error: expect.stringContaining('spend cap') });
    expect((await dumpStatus(stub, id)).status).toBe('processing');
    expect(await rows(stub, 'SELECT 1 FROM signals')).toHaveLength(0);
    expect(await alarmAt(stub)).toBe(tomorrow.getTime());
  });
});

describe('nextWake', () => {
  it('is the earliest queued job, a running job going stale, or the next UTC midnight', async () => {
    const stub = fresh();
    const id = await capture(stub, 'One note.');
    await waitFor(async () => (await dumpStatus(stub, id)).status === 'done', 'the dump to be processed');
    await quiet(stub);
    await inDo(stub, instance => {
      const db = instance.db as never;
      const now = new Date('2026-06-01T10:00:00.000Z');
      const set = (sql: string, ...args: unknown[]) => (instance.db.prepare(sql).run(...args));
      set("UPDATE jobs SET status='queued',run_after='2026-06-01T10:20:00.000Z'");
      expect(nextWake(db, now).toISOString()).toBe('2026-06-01T10:20:00.000Z');
      set("UPDATE jobs SET run_after='2026-06-05T00:00:00.000Z'");
      expect(nextWake(db, now).toISOString()).toBe('2026-06-02T00:00:00.000Z');
      set("UPDATE jobs SET status='running',locked_at='2026-06-01T09:55:00.000Z'");
      expect(nextWake(db, now).toISOString()).toBe(new Date(Date.parse('2026-06-01T09:55:00.000Z') + STALE_AFTER_MS + 1000).toISOString());
      set("UPDATE jobs SET run_after='2026-06-01T09:00:00.000Z',status='queued'");
      expect(nextWake(db, now).toISOString()).toBe(now.toISOString());
    });
  });
});

describe('chat', () => {
  it('streams an answer with display tools, captures the dump first, and records the reply', async () => {
    const stub = fresh();
    const theme = await (await post(stub, '/api/tools/writeTheme', { name: 'Otters' })).json() as { id: string };
    await post(stub, '/api/tools/writeTheory', { claim: 'Otters hold hands', body: 'x', tripwire: 'y', themes: [theme.id], confidence: 2 });
    const res = await post(stub, '/api/chat', { messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'What do I think about otters hold hands?' }] }] });
    expect(res.status).toBe(200);
    const dumpId = res.headers.get('X-Aber-Dump-Id')!;
    expect(dumpId).toBeTruthy();
    const body = await res.text();
    expect(body).toContain('showTheory');
    expect(body).toContain('current evidence');
    expect((await rows(stub, 'SELECT 1 FROM replies WHERE dump_id=?', dumpId)).length).toBeGreaterThan(0);
    const run = (await rows(stub, "SELECT status,provider FROM agent_runs WHERE job='chat'"))[0]!;
    expect(run).toMatchObject({ status: 'done', provider: 'fake' });
  });
});
