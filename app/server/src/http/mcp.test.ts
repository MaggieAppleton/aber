import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDatabase, migrate, type Database } from '../db/index.js';
import { createTools } from '../tools/index.js';
import { seed } from '../seed.js';
import { createApp } from './app.js';

const WRITE_VERB = /^(create|update|set|add|delete|remove|discard|merge|accept|dismiss|capture|save|write|confirm|restore|purge|reply|draft|suggest)/i;

describe('MCP read and search endpoint', () => {
  let db: Database;
  let server: ReturnType<typeof serve>;
  let url: URL;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    db = createDatabase(); seed(db);
    app = createApp(db, createTools(db), { dataDir: '/tmp/aber-mcp-test-unused' });
    await new Promise<void>(done => { server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => done()); });
    url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  });
  afterAll(() => { server.close(); db.close(); });

  async function connect() {
    const client = new Client({ name: 'aber-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(url));
    return client;
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBeFalsy();
    return JSON.parse((result.content as { text: string }[])[0].text);
  };

  it('lists only described read tools', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['aber_capture_dump', 'aber_get', 'aber_list_dumps', 'aber_list_prototypes', 'aber_list_signals', 'aber_list_themes', 'aber_list_theories', 'aber_search']);
    for (const tool of tools) {
      expect(tool.description!.length).toBeGreaterThan(30);
      if (tool.name === 'aber_capture_dump') {
        expect(tool.annotations?.readOnlyHint).toBe(false);
        expect(tool.annotations?.destructiveHint).toBe(false);
        expect(tool.description).toMatch(/verbatim|word for word|faithful/i);
        continue;
      }
      expect(tool.name).not.toMatch(WRITE_VERB);
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    const unknown = await client.callTool({ name: 'createSignal', arguments: {} });
    expect(unknown.isError).toBe(true);
    await client.close();
  });

  it('searches and reads seeded themes, theories, signals, dumps and prototypes', async () => {
    const client = await connect();
    const hits = await call(client, 'aber_search', { query: 'price' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.map((h: { id: string }) => h.id)).toContain('s1');
    expect(hits.find((h: { id: string }) => h.id === 's1').kind).toBe('signal');
    expect(await call(client, 'aber_search', { query: 'no-such-phrase-xyz' })).toEqual([]);

    const themes = await call(client, 'aber_list_themes');
    expect(themes.map((t: { id: string }) => t.id)).toContain('cost');
    const theme = await call(client, 'aber_get', { kind: 'theme', id: 'cost' });
    expect(theme.name).toBe('Cost of intelligence');
    expect((await call(client, 'aber_list_theories', { themeId: 'cost' })).map((t: { id: string }) => t.id)).toContain('t1');
    const theory = await call(client, 'aber_get', { kind: 'theory', id: 't1' });
    expect(theory.claim).toBeTruthy();
    expect(theory.evidence.length).toBeGreaterThan(0);
    expect((await call(client, 'aber_get', { kind: 'signal', id: 's1' })).gist).toMatch(/price/i);
    expect((await call(client, 'aber_list_signals', { limit: 3 })).signals).toHaveLength(3);
    const dumps = await call(client, 'aber_list_dumps');
    expect(dumps.length).toBeGreaterThan(0);
    expect((await call(client, 'aber_get', { kind: 'dump', id: dumps[0].id })).id).toBe(dumps[0].id);
    const prototypes = await call(client, 'aber_list_prototypes');
    expect(prototypes.length).toBeGreaterThan(0);
    expect((await call(client, 'aber_get', { kind: 'prototype', id: prototypes[0].id })).id).toBe(prototypes[0].id);
    const missing = await client.callTool({ name: 'aber_get', arguments: { kind: 'theory', id: 'nope' } });
    expect(missing.isError).toBe(true);
    await client.close();
  });

  it('captures a dump like the app does, once per idempotency key, marked as agent-sent', async () => {
    const client = await connect();
    const args = { text: '  An idea, verbatim\n\nwith spacing.  ', urls: ['https://WWW.Example.com/a?utm_source=x'], idempotencyKey: 'retry-key-0001', agent: 'Test Agent' };
    const first = await call(client, 'aber_capture_dump', args);
    const again = await call(client, 'aber_capture_dump', args);
    expect(again.id).toBe(first.id);
    const row = db.prepare('SELECT text,captured_from,captured_via,idempotency_key,status FROM dumps WHERE id=?').get(first.id);
    expect(db.prepare('SELECT text FROM private_originals WHERE object_id=?').get(first.id)).toEqual({ text: args.text });
    expect(row).toEqual({ text: '', captured_from: 'shortcut', captured_via: 'mcp:Test Agent', idempotency_key: 'mcp:retry-key-0001', status: 'received' });
    expect(db.prepare('SELECT url_normalised FROM dump_attachments WHERE dump_id=?').get(first.id)).toEqual({ url_normalised: 'https://example.com/a' });
    expect(db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind='process_dump' AND payload_json LIKE ?").get(`%${first.id}%`)).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM events WHERE tool='captureDump' AND object_id=?").get(first.id)).toEqual({ n: 1 });
    const empty = await client.callTool({ name: 'aber_capture_dump', arguments: { idempotencyKey: 'retry-key-0002' } });
    expect(empty.isError).toBe(true);
    const noKey = await client.callTool({ name: 'aber_capture_dump', arguments: { text: 'x' } });
    expect(noKey.isError).toBe(true);
    await client.close();
  });

  it('writes nothing from read tools', async () => {
    const before = db.prepare('SELECT (SELECT COUNT(*) FROM events) e,(SELECT COUNT(*) FROM signals) s,(SELECT COUNT(*) FROM jobs) j').get();
    const client = await connect();
    await call(client, 'aber_search', { query: 'a' });
    await call(client, 'aber_get', { kind: 'theory', id: 't1' });
    await client.close();
    expect(db.prepare('SELECT (SELECT COUNT(*) FROM events) e,(SELECT COUNT(*) FROM signals) s,(SELECT COUNT(*) FROM jobs) j').get()).toEqual(before);
  });

  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } } };
  const post = (headers: Record<string, string>, target = '/mcp') => app.request(target, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(init) });

  it('refuses foreign hosts and origins', async () => {
    expect((await post({})).status).toBe(200);
    expect((await post({}, 'http://evil.example/mcp')).status).toBe(403);
    expect((await post({ Host: 'evil.example' }, 'http://127.0.0.1/mcp')).status).toBe(403);
    expect((await post({ Origin: 'https://evil.example' })).status).toBe(403);
  });

  it('answers GET and DELETE with 405 because it keeps no sessions', async () => {
    expect((await app.request('/mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } })).status).toBe(405);
    expect((await app.request('/mcp', { method: 'DELETE' })).status).toBe(405);
  });
});
