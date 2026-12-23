import { SELF, createScheduledController, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env as bindings } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import type { Env } from '../src/env.js';

const env = bindings as unknown as Env;
const ADMIN = { authorization: 'Bearer test-admin-token-0000000000000000005' };
const admin = (path: string, init: RequestInit = {}) => SELF.fetch(`http://localhost${path}`, { ...init, headers: { ...ADMIN, 'content-type': 'application/json', ...(init.headers as object) } });
const json = async (path: string, init?: RequestInit) => { const res = await admin(path, init); return { status: res.status, body: await res.json() as any }; };
async function login() {
  const res = await SELF.fetch('http://localhost/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-login-token-0000000000000002' }) });
  return res.headers.get('set-cookie')!.split(';')[0]!;
}
const tool = async (name: string, input: object) => {
  const res = await SELF.fetch(`http://localhost/api/tools/${name}`, { method: 'POST', headers: { cookie: await login(), 'content-type': 'application/json' }, body: JSON.stringify(input) });
  expect(res.status).toBe(200); return res.json() as Promise<any>;
};
const hex = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
const clean = (body: any) => ({ counts: body.counts, hashes: body.hashes });

async function putMedia(path: string, bytes: Uint8Array<ArrayBuffer>, type = 'image/png') {
  const res = await admin(`/api/admin/media?path=${path}&sha256=${await hex(bytes)}&type=${encodeURIComponent(type)}`, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
  expect(res.status).toBe(200);
}
/** Seeds notes through the app's own tools, then adds one media row and its file the way the move script does. */
async function seed(suffix: string) {
  const theme = await tool('writeTheme', { name: `Slow tools ${suffix}` });
  await tool('writeTheory', { claim: `Tools that wait get used longer ${suffix}`, body: 'Made-up.', themes: [theme.id], confidence: 3 });
  await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie: await login(), 'content-type': 'application/json' }, body: JSON.stringify({ text: `A made-up note about kettles ${suffix}`, from: 'web' }) });
  const bytes = crypto.getRandomValues(new Uint8Array(5000));
  const path = `2026/12/move-${suffix}.png`;
  await putMedia(path, bytes);
  const exported = (await json('/api/admin/export')).body;
  const person = exported.tables.people[0];
  exported.tables.media.push({ id: `media-${suffix}`, owner_id: 'maggie', path, mime: 'image/png', bytes: bytes.length, sha256: await hex(bytes), created_at: '2026-12-01T10:00:00.000Z', created_by: 'person:maggie', updated_at: '2026-12-01T10:00:00.000Z', updated_by: 'person:maggie', privacy_state: 'unchecked' });
  expect(person.id).toBe('maggie');
  expect((await json('/api/admin/import?replace=1', { method: 'POST', body: JSON.stringify({ tables: exported.tables }) })).status).toBe(200);
  return { bytes, path };
}

describe('admin routes', () => {
  it('only answer to the admin token; sessions and other tokens are refused', async () => {
    expect((await SELF.fetch('http://localhost/api/admin/manifest')).status).toBe(401);
    const cookie = await login();
    expect((await SELF.fetch('http://localhost/api/admin/manifest', { headers: { cookie } })).status).toBe(401);
    for (const token of ['test-mcp-token-0000000000000000004', 'test-capture-token-00000000000003', 'test-admin-token-wrong0000000000000005']) {
      expect((await SELF.fetch('http://localhost/api/admin/export', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    }
    expect((await admin('/api/admin/manifest')).status).toBe(200);
  });
});

describe('moving data in', () => {
  it('replaces the Worker state in one step, keeping ids and text, and queues nothing', async () => {
    await seed('a');
    const before = (await json('/api/admin/manifest')).body;
    expect(before.counts.dumps).toBeGreaterThan(0);
    expect(before.media.every((m: any) => m.ok)).toBe(true);
    const exported = (await json('/api/admin/export')).body;
    exported.tables.jobs.push({ id: 'job-live', kind: 'process_dump', payload_json: '{}', status: 'queued', attempts: 0, run_after: '2026-01-01T00:00:00.000Z', created_at: '2026-01-01T00:00:00.000Z', owner_id: 'maggie', created_by: 'person:maggie', updated_at: '2026-01-01T00:00:00.000Z', updated_by: 'person:maggie' });
    exported.tables.jobs = exported.tables.jobs.filter((j: any) => j.status !== 'queued' || j.id === 'job-live');
    // A run recorded against the skipped job (a retry in flight when a backup was taken) must not break the load.
    exported.tables.agent_runs.push({ id: 'run-of-live-job', job_id: 'job-live', job: 'process_dump', attempt: 1, provider: 'openai', model: 'm', prompt_version: 'v', status: 'failed', started_at: '2026-01-01T00:00:00.000Z', owner_id: 'maggie' });
    // Change the live state so the import has to put it back.
    await tool('writeTheme', { name: 'Added after the snapshot' });
    const result = await json('/api/admin/import?replace=1', { method: 'POST', body: JSON.stringify({ tables: exported.tables }) });
    expect(result.status).toBe(200);
    expect(result.body.skippedJobs).toBe(1);
    const after = (await json('/api/admin/manifest')).body;
    expect(after.counts.themes).toBe(before.counts.themes);
    expect(after.hashes.dumps).toBe(before.hashes.dumps);
    expect(after.hashes.themes).toBe(before.hashes.themes);
    const exportedAfter = (await json('/api/admin/export')).body;
    expect(exportedAfter.tables.jobs.some((j: any) => j.id === 'job-live')).toBe(false);
    expect(exportedAfter.tables.agent_runs.find((r: any) => r.id === 'run-of-live-job').job_id).toBeNull();
  });
  it('exports a table in pages that add up to the whole export', async () => {
    await seed('p');
    const whole = (await json('/api/admin/export')).body;
    const index = (await json('/api/admin/export?index=1')).body;
    expect(index.tables).toEqual(Object.keys(whole.tables));
    const rows: any[] = [];
    // max=1 forces one row per page, so the cursor has to continue exactly where the last page stopped.
    for (let after: number | null = 0; after !== null;) {
      const page: any = (await json(`/api/admin/export?table=themes&max=1&after=${after}`)).body;
      rows.push(...page.rows); after = page.next;
    }
    expect(rows).toEqual(whole.tables.themes);
    expect((await admin('/api/admin/export?table=nope')).status).toBe(404);
    expect((await admin('/api/admin/export?table=events&after=-1')).status).toBe(400);
  });
  it('refuses to overwrite without replace, and changes nothing when the data is wrong', async () => {
    await seed('b');
    const exported = (await json('/api/admin/export')).body;
    const before = clean((await json('/api/admin/manifest')).body);
    const refused = await json('/api/admin/import', { method: 'POST', body: JSON.stringify({ tables: exported.tables }) });
    expect(refused.status).toBe(409); expect(refused.body.error).toContain('replace');
    const broken = structuredClone(exported.tables);
    broken.dump_attachments = [{ id: 'att-orphan', dump_id: 'no-such-dump', kind: 'link', url: 'https://example.org', position: 0 }];
    const bad = await json('/api/admin/import?replace=1', { method: 'POST', body: JSON.stringify({ tables: broken }) });
    expect(bad.status).toBe(409); expect(bad.body.error).toContain('foreign key');
    for (const tables of [{ nope: [{ id: 1 }] }, { dumps: [{ id: 'z', not_a_column: 1 }] }]) {
      expect((await json('/api/admin/import?replace=1', { method: 'POST', body: JSON.stringify({ tables }) })).status).toBe(409);
    }
    expect(clean((await json('/api/admin/manifest')).body)).toEqual(before);
  });
  it('rejects a media file that does not match its checksum, and unsafe paths', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const wrong = await admin(`/api/admin/media?path=2026/12/x.png&sha256=${'0'.repeat(64)}`, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
    expect(wrong.status).toBe(400);
    expect(await env.MEDIA!.head('media/2026/12/x.png')).toBeNull();
    for (const path of ['../secret', 'a/../b', '/abs', 'a//b']) {
      expect((await admin(`/api/admin/media?path=${encodeURIComponent(path)}&sha256=${await hex(bytes)}`, { method: 'PUT', body: bytes })).status).toBe(400);
    }
  });
});

describe('backup and restore', () => {
  it('backs up to the second bucket and restores exactly, bringing back a lost media file', async () => {
    const { bytes, path } = await seed('c');
    const before = clean((await json('/api/admin/manifest')).body);
    const made = await json('/api/admin/backups', { method: 'POST' });
    expect(made.status).toBe(201);
    expect(made.body.complete).toBe(true);
    expect(made.body.counts.dumps).toBe(before.counts.dumps);
    expect(await env.BACKUPS!.head(`media/${path}`)).not.toBeNull();
    // Wreck the live state: a new theme, a different dump, and the media file gone.
    await tool('writeTheme', { name: 'Should vanish on restore' });
    await SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { cookie: await login(), 'content-type': 'application/json' }, body: JSON.stringify({ text: 'a later note', from: 'web' }) });
    await env.MEDIA!.delete(`media/${path}`);
    const restored = await json('/api/admin/restore', { method: 'POST', body: JSON.stringify({ id: made.body.id }) });
    expect(restored.status).toBe(200);
    expect(restored.body.mediaRestored).toBeGreaterThanOrEqual(1);
    const after = (await json('/api/admin/manifest')).body;
    expect(clean(after)).toEqual(before);
    expect(after.media.every((m: any) => m.ok)).toBe(true);
    const file = await env.MEDIA!.get(`media/${path}`);
    expect(await hex(new Uint8Array(await file!.arrayBuffer()))).toBe(await hex(bytes));
    const names = (await json('/api/admin/backups')).body.map((m: any) => m.label);
    expect(names).toContain('before-restore');
  });
  it('refuses a damaged or incomplete backup and leaves the data alone', async () => {
    await seed('d');
    const made = (await json('/api/admin/backups', { method: 'POST' })).body;
    const before = clean((await json('/api/admin/manifest')).body);
    const key = `snapshots/${made.id}/aber.json.gz`;
    const original = await (await env.BACKUPS!.get(key))!.arrayBuffer();
    const damaged = new Uint8Array(original.slice(0)); damaged[damaged.length - 12]! ^= 0xff;
    await env.BACKUPS!.put(key, damaged);
    expect((await json('/api/admin/restore', { method: 'POST', body: JSON.stringify({ id: made.id }) })).body.error).toContain('checksum');
    await env.BACKUPS!.put(key, original);
    const media = (await json('/api/admin/export')).body.media[0].path;
    await env.MEDIA!.delete(`media/${media}`); await env.BACKUPS!.delete(`media/${media}`);
    expect((await json('/api/admin/restore', { method: 'POST', body: JSON.stringify({ id: made.id }) })).body.error).toContain('neither bucket');
    expect((await json('/api/admin/restore', { method: 'POST', body: JSON.stringify({ id: 'nope' }) })).status).toBe(409);
    expect(clean((await json('/api/admin/manifest')).body).counts).toEqual(before.counts);
  });
  it('runs from the daily schedule', async () => {
    await seed('e');
    const before = (await json('/api/admin/backups')).body.length;
    const ctx = createExecutionContext();
    await (worker.scheduled as any)(createScheduledController({ cron: '17 3 * * *' }), env, ctx);
    await waitOnExecutionContext(ctx);
    const list = (await json('/api/admin/backups')).body;
    expect(list.length).toBe(before + 1);
    expect(list[0].label).toBe('scheduled');
  });
});

describe('every route that returns data needs a login', () => {
  const routes: [string, string][] = [
    ['GET', '/'], ['GET', '/index.html'], ['GET', '/assets/index.js'], ['GET', '/anything/else'],
    ['GET', '/api/world'], ['GET', '/api/signals'], ['GET', '/api/dumps'], ['GET', '/api/dumps?bin=1'], ['GET', '/api/dumps/x'],
    ['GET', '/api/objects/theory/x'], ['GET', '/api/link-preview?url=https://example.org'], ['GET', '/api/events/stream'],
    ['GET', '/media/anything'], ['GET', '/media/anything?original'], ['POST', '/api/tools/writeTheme'], ['POST', '/api/chat'],
    ['POST', '/api/uploads'], ['PUT', '/api/uploads/x/parts/1'], ['POST', '/api/uploads/x/complete'], ['DELETE', '/api/uploads/x'],
    ['POST', '/api/media'], ['GET', '/api/nothing'], ['POST', '/mcp'], ['GET', '/mcp'], ['GET', '/api/admin/backups'], ['POST', '/api/admin/restore'],
  ];
  it('answers a stranger with 401, 403 or a redirect to /login, never data', async () => {
    for (const [method, path] of routes) {
      const res = await SELF.fetch(`http://localhost${path}`, { method, redirect: 'manual', headers: { 'content-type': 'application/json' }, body: method === 'POST' || method === 'PUT' ? '{}' : undefined });
      const ok = res.status === 401 || res.status === 403 || (res.status === 302 && res.headers.get('location') === '/login');
      expect(ok, `${method} ${path} -> ${res.status}`).toBe(true);
      expect(res.headers.get('content-type') || '').not.toMatch(/image|audio|video/);
    }
  });
  it('also refuses the capture token everywhere except posting dumps and media, and an expired or forged cookie', async () => {
    const capture = { authorization: 'Bearer test-capture-token-00000000000003' };
    for (const [method, path] of routes.filter(([m, p]) => !(m === 'POST' && (p === '/api/media')) && p !== '/mcp' && !p.startsWith('/api/admin'))) {
      const res = await SELF.fetch(`http://localhost${path}`, { method, redirect: 'manual', headers: { ...capture, 'content-type': 'application/json' }, body: method === 'POST' || method === 'PUT' ? '{}' : undefined });
      expect([401, 403, 302], `${method} ${path}`).toContain(res.status);
    }
    const forged = await SELF.fetch('http://localhost/api/world', { headers: { cookie: 'aber_session=v1.9999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } });
    expect(forged.status).toBe(401);
  });
});
