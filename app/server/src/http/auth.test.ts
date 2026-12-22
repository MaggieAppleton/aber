import { afterEach, beforeEach, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDatabase, migrate, type Database } from '../db/index.js';
import { createTools } from '../tools/index.js';
import { createApp } from './app.js';
import { signSession, verifySession, SESSION_COOKIE } from './auth.js';

const auth = { sessionSecret: 's'.repeat(40), loginToken: 'l'.repeat(40), captureToken: 'c'.repeat(40), mcpToken: 'm'.repeat(40), insecureCookies: false };
const host = 'aber.tail1234.ts.net';
const url = (path: string) => `https://${host}${path}`;
let db: Database;
let now = Date.UTC(2026, 0, 1);
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  now = Date.UTC(2026, 0, 1);
  db = createDatabase(); migrate(db);
  db.prepare('INSERT OR IGNORE INTO people(id,name,created_at) VALUES(?,?,?)').run('maggie', 'Synthetic reviewer', new Date().toISOString());
  app = createApp(db, createTools(db), { allowedHosts: [host], auth, authOptions: { failureDelayMs: 0, now: () => now } });
});
afterEach(() => db.close());

const login = (token: unknown) => app.request(url('/api/session'), { method: 'POST', headers: { 'Content-Type': 'application/json', Host: host, Origin: `https://${host}` }, body: JSON.stringify({ token }) });
async function cookie() {
  const response = await login(auth.loginToken);
  return /aber_session=[^;]+/.exec(response.headers.get('set-cookie') || '')![0];
}
const get = (path: string, headers: Record<string, string> = {}) => app.request(url(path), { headers: { Host: host, ...headers } });
const post = (path: string, headers: Record<string, string> = {}, body: unknown = { text: 'Hello' }) => app.request(url(path), { method: 'POST', headers: { Host: host, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

it('answers /healthz and /login without credentials', async () => {
  expect((await get('/healthz')).status).toBe(200);
  const page = await get('/login');
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('location.hash'); expect(html).toContain('history.replaceState'); expect(html).toContain('/api/session');
  expect(page.headers.get('content-security-policy')).toContain("script-src 'sha256-");
});

it('returns 401 JSON for every API and media route, and redirects pages to /login', async () => {
  for (const [method, path] of [['GET', '/api/world'], ['GET', '/api/dumps'], ['GET', '/api/dumps/x'], ['GET', '/api/signals'], ['GET', '/api/objects/theme/x'], ['GET', '/api/events/stream'], ['GET', '/api/link-preview?url=https://example.com'], ['POST', '/api/tools/anything'], ['POST', '/api/chat'], ['GET', '/api/unknown'], ['GET', '/media/anything']]) {
    const response = await app.request(url(path), { method, headers: { Host: host } });
    expect(response.status, `${method} ${path}`).toBe(401);
    expect(await response.json()).toEqual({ error: 'Sign in required' });
  }
  for (const path of ['/', '/themes/x', '/index.html']) {
    const response = await get(path);
    expect(response.status, path).toBe(302);
    expect(response.headers.get('location')).toBe('/login');
  }
});

it('rejects wrong login tokens with 401 and sets no cookie', async () => {
  for (const token of ['wrong', '', undefined, 123, 'l'.repeat(39), 'l'.repeat(41)]) {
    const response = await login(token);
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  }
  expect((await app.request(url('/api/session'), { method: 'POST', headers: { Host: host, 'Content-Type': 'application/json' }, body: 'not json' })).status).toBe(401);
});

it('sets a signed HttpOnly Secure SameSite=Strict cookie for 400 days on the right token', async () => {
  const response = await login(auth.loginToken);
  expect(response.status).toBe(204);
  const header = response.headers.get('set-cookie')!;
  expect(header).toMatch(/^aber_session=v1\.\d+\.[A-Za-z0-9_-]{43};/);
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', `Max-Age=${400 * 24 * 60 * 60}`]) expect(header).toContain(part);
  expect(header).not.toContain(auth.loginToken); expect(header).not.toContain(auth.sessionSecret);
  const world = await get('/api/world', { Cookie: await cookie() });
  expect(world.status).toBe(200);
  expect((await get('/', { Cookie: await cookie() })).status).not.toBe(302);
});

it('rejects tampered, foreign-secret and expired cookies', async () => {
  const good = (await cookie()).split('=')[1];
  const [version, expiry, signature] = good.split('.');
  const forged = [
    `${version}.${Number(expiry) + 1000}.${signature}`,
    `${version}.${expiry}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
    signSession('x'.repeat(40), Math.floor(now / 1000) + 1000),
    signSession(auth.sessionSecret, Math.floor(now / 1000) - 1),
    'garbage', '',
  ];
  for (const value of forged) expect((await get('/api/world', { Cookie: `${SESSION_COOKIE}=${value}` })).status, value).toBe(401);
  expect(verifySession(auth.sessionSecret, good, Math.floor(now / 1000))).toBe(true);
});

it('limits failed login attempts and recovers after a minute', async () => {
  for (let i = 0; i < 10; i++) expect((await login('nope')).status).toBe(401);
  expect((await login('nope')).status).toBe(429);
  expect((await login(auth.loginToken)).status).toBe(429);
  now += 61_000;
  expect((await login(auth.loginToken)).status).toBe(204);
});

it('clears the cookie on logout', async () => {
  const response = await app.request(url('/api/session/logout'), { method: 'POST', headers: { Host: host, Origin: `https://${host}` } });
  expect(response.status).toBe(204);
  expect(response.headers.get('set-cookie')).toMatch(/aber_session=;.*Max-Age=0/i);
});

it('scopes the capture bearer token to POST /api/dumps and /api/media', async () => {
  const bearer = { Authorization: `Bearer ${auth.captureToken}` };
  expect((await post('/api/dumps', bearer)).status).toBe(201);
  expect((await post('/api/media', bearer)).status).not.toBe(401);
  expect((await post('/api/media', bearer)).status).not.toBe(403);
  for (const [method, path] of [['GET', '/api/world'], ['GET', '/api/dumps'], ['GET', '/api/events/stream'], ['GET', '/media/x'], ['POST', '/api/tools/x'], ['POST', '/api/chat'], ['GET', '/api/dumps/x']]) {
    const response = await app.request(url(path), { method, headers: { Host: host, ...bearer, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    expect(response.status, `${method} ${path}`).toBe(403);
  }
  expect((await get('/', bearer)).status).toBe(403);
  expect((await post('/api/dumps', { Authorization: 'Bearer wrong' })).status).toBe(401);
  expect((await post('/api/dumps', { Authorization: `Bearer ${auth.loginToken}` })).status).toBe(401);
});

it('keeps the allowed-host and Origin guards in front of auth', async () => {
  expect((await app.request('https://evil.com/healthz', { headers: { Host: 'evil.com' } })).status).toBe(403);
  const response = await post('/api/dumps', { Authorization: `Bearer ${auth.captureToken}`, Origin: 'https://evil.com' });
  expect(response.status).toBe(403);
});

it('leaves local mode without secrets unchanged: no auth and no session routes', async () => {
  const local = createApp(db, createTools(db), { auth: null });
  expect((await local.request('http://localhost/api/world', { headers: { Host: 'localhost' } })).status).toBe(200);
  expect((await local.request('http://localhost/api/session', { method: 'POST', headers: { Host: 'localhost' }, body: '{}' })).status).toBe(404);
});

const mcpBody = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const mcpHeaders = { Accept: 'application/json, text/event-stream' };

it('answers /mcp 401 without a token or with one that is not the MCP token', async () => {
  for (const headers of [{} as Record<string, string>, { Authorization: 'Bearer wrong' }, { Authorization: `Bearer ${auth.loginToken}` }, { Authorization: `Bearer ${auth.sessionSecret}` }, { Cookie: await cookie() }]) {
    const response = await post('/mcp', { ...mcpHeaders, ...headers }, mcpBody);
    expect(response.status, JSON.stringify(headers).slice(0, 30)).toBe(401);
  }
  expect((await get('/mcp')).status).toBe(401);
});

it('answers /mcp 403 for the capture token, and 403 elsewhere for the MCP token', async () => {
  expect((await post('/mcp', { ...mcpHeaders, Authorization: `Bearer ${auth.captureToken}` }, mcpBody)).status).toBe(403);
  const bearer = { Authorization: `Bearer ${auth.mcpToken}` };
  for (const [method, path] of [['GET', '/api/world'], ['POST', '/api/dumps'], ['POST', '/api/media'], ['POST', '/api/tools/x'], ['GET', '/media/x'], ['GET', '/'], ['GET', '/mcp/other']]) {
    const response = await app.request(url(path), { method, headers: { Host: host, ...bearer, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    expect(response.status, `${method} ${path}`).toBe(403);
  }
});

it('serves /mcp to the MCP token and still enforces the host and Origin guards', async () => {
  const bearer = { ...mcpHeaders, Authorization: `Bearer ${auth.mcpToken}` };
  const response = await post('/mcp', bearer, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  expect(response.status).toBe(200);
  expect((await app.request('https://evil.com/mcp', { method: 'POST', headers: { Host: 'evil.com', ...bearer }, body: JSON.stringify(mcpBody) })).status).toBe(403);
});

it('lets a real MCP client use /mcp with the right token only', async () => {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(done => server.once('listening', () => done()));
  const target = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  const connect = async (token?: string) => {
    const client = new Client({ name: 'aber-auth-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(target, token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined));
    return client;
  };
  try {
    const client = await connect(auth.mcpToken);
    expect((await client.listTools()).tools.map(t => t.name)).toContain('aber_search');
    expect((await client.callTool({ name: 'aber_list_themes', arguments: {} })).isError).toBeFalsy();
    await client.close();
    await expect(connect()).rejects.toThrow();
    await expect(connect(auth.captureToken)).rejects.toThrow();
  } finally { server.close(); }
});

it('allows a plain-HTTP cookie only when the local-only flag is set', async () => {
  const local = createApp(db, createTools(db), { auth: { ...auth, insecureCookies: true }, authOptions: { failureDelayMs: 0 } });
  const response = await local.request('http://localhost/api/session', { method: 'POST', headers: { Host: 'localhost', 'Content-Type': 'application/json' }, body: JSON.stringify({ token: auth.loginToken }) });
  expect(response.status).toBe(204);
  expect(response.headers.get('set-cookie')).not.toContain('Secure');
});
