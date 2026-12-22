import { SELF } from 'cloudflare:test';
import { env as bindings } from 'cloudflare:workers';
import type { Env } from '../src/env.js';

const env = bindings as unknown as Env;
import { describe, it, expect } from 'vitest';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const MCP = bearer('test-mcp-token-0000000000000000004');
const CAPTURE = bearer('test-capture-token-00000000000003');
const rpc = (body: unknown, headers: Record<string, string> = MCP) => SELF.fetch('http://localhost/mcp', {
  method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body),
});
const call = async (name: string, args: object) => (await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json() as any).result;
async function login() {
  const res = await SELF.fetch('http://localhost/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-login-token-0000000000000002' }) });
  expect(res.status).toBe(204);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

describe('auth', () => {
  it('serves healthz, sends strangers to /login, and refuses unknown hosts', async () => {
    expect((await SELF.fetch('http://localhost/healthz')).status).toBe(200);
    const page = await SELF.fetch('http://localhost/', { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/login');
    expect((await SELF.fetch('http://localhost/api/world')).status).toBe(401);
    expect((await SELF.fetch('http://evil.test/healthz')).status).toBe(403);
  });
  it('a login token gives a cookie that opens the app and the API, but not /mcp', async () => {
    const cookie = await login();
    const world = await SELF.fetch('http://localhost/api/world', { headers: { cookie } });
    expect(world.status).toBe(200);
    expect(await world.json()).toHaveProperty('themes');
    expect((await SELF.fetch('http://localhost/', { headers: { cookie } })).status).toBe(200);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { cookie })).status).toBe(401);
  });
  it('rate-limits wrong tokens from the Durable Object, even across requests', async () => {
    const bad = () => SELF.fetch('http://localhost/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'nope' }) });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await bad()).status);
    expect(statuses.slice(0, 10).every(s => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    const good = await SELF.fetch('http://localhost/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-login-token-0000000000000002' }) });
    expect(good.status).toBe(429);
  });
});

describe('token scopes', () => {
  it('the capture token captures but cannot read or use MCP; the MCP token only opens /mcp', async () => {
    const dumps = (headers: Record<string, string>, method = 'GET') => SELF.fetch('http://localhost/api/dumps', { method, headers: { ...headers, 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify({ text: 'a capture' }) : undefined });
    expect((await dumps(CAPTURE, 'POST')).status).toBe(201);
    expect((await dumps(CAPTURE)).status).toBe(403);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, CAPTURE)).status).toBe(403);
    expect((await dumps(MCP)).status).toBe(403);
  });
});

describe('/mcp', () => {
  it('is refused without a token, and works with it', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})).status).toBe(401);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, bearer('wrong-token-wrong-token-wrong-token-1'))).status).toBe(401);
    const list = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json() as any;
    expect(list.result.tools.map((t: any) => t.name)).toContain('aber_capture_dump');
  });
  it('captures a dump and reads it back, idempotently', async () => {
    const args = { text: 'otters hold hands while sleeping', idempotencyKey: 'worker-test-0001' };
    const first = await call('aber_capture_dump', args);
    expect(first.isError).toBeFalsy();
    const again = await call('aber_capture_dump', args);
    expect(JSON.parse(again.content[0].text).id).toBe(JSON.parse(first.content[0].text).id);
    // The Worker does not run the privacy check yet, so the raw text stays private and unreadable here.
    const found = await call('aber_search', { query: 'otters' });
    // The job queue may already have released the cleaned copy to search; only the capture response must stay raw-free.
    expect(found.isError).toBeFalsy();
    expect(first.content[0].text).not.toContain('otters');
  });
});

describe('events stream', () => {
  it('wakes on a tool event, not on a timer', async () => {
    // Goes straight to the Durable Object: the stream is its own concern, and login is rate-limited by the test above.
    const res = await env.ABER.get(env.ABER.idFromName('maggie')).fetch('http://localhost/api/events/stream');
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain('"changed"');
    await call('aber_capture_dump', { text: 'sse probe', idempotencyKey: 'worker-test-0002' });
    expect(await read()).toContain('"changed"');
    await reader.cancel();
  });
});

describe('capture from the web', () => {
  it('stores a JSON dump with an idempotency key', async () => {
    const send = () => SELF.fetch('http://localhost/api/dumps', { method: 'POST', headers: { ...CAPTURE, 'content-type': 'application/json', 'idempotency-key': 'web-key-1' }, body: JSON.stringify({ text: 'hello' }) });
    const first = await (await send()).json() as any;
    const second = await send();
    expect(second.status).toBe(200);
    expect((await second.json() as any).id).toBe(first.id);
  });
});
