import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const PRIVATE_PATHS = ['/api/world', '/api/dumps', '/api/session', '/api/admin/export', '/media/anything', '/media/x?original', '/mcp', '/login', '/healthz'];

function fakeEnv(world: string | null) {
  const reads: string[] = [];
  const put: string[] = [];
  const bucket = {
    get: async (key: string) => { reads.push(key); return key === 'world.json' && world !== null ? { body: new Response(world).body, httpEtag: '"v1"', text: async () => world } : null; },
    put: async (key: string) => { put.push(key); },
    delete: async (key: string) => { put.push(key); },
  };
  const assets = { fetch: async () => new Response('<html>shell</html>', { headers: { 'content-type': 'text/html' } }) };
  return { env: { PUBLIC_SITE: bucket, ASSETS: assets } as any, reads, put };
}
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const get = (env: any, path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://aber-public.test${path}`, init), env, ctx);

describe('public Worker', () => {
  it('serves the published world and nothing else from the bucket', async () => {
    const { env, reads } = fakeEnv('{"themes":[]}');
    const res = await get(env, '/world.json');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"themes":[]}');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(reads).toEqual(['world.json']);
  });

  it('says so, without caching, when nothing is published', async () => {
    const { env } = fakeEnv(null);
    const res = await get(env, '/world.json');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses every other method, and has no private route of any kind', async () => {
    const { env, reads, put } = fakeEnv('{}');
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect((await get(env, '/world.json', { method })).status, method).toBe(405);
    for (const path of PRIVATE_PATHS) {
      const res = await get(env, path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain('shell');
    }
    expect(put).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('is configured with only the published bucket: no Durable Object, no other bucket, no secrets, no cron, no static-asset bypass of the Worker', () => {
    expect(config.name).toBe('aber-public');
    expect(Object.keys(config).filter(k => ['durable_objects', 'migrations', 'triggers', 'kv_namespaces', 'd1_databases', 'queues', 'ai', 'services', 'vectorize', 'hyperdrive', 'analytics_engine_datasets', 'routes', 'route', 'unsafe', 'ratelimits'].includes(k))).toEqual([]);
    expect(config.r2_buckets).toEqual([{ binding: 'PUBLIC_SITE', bucket_name: 'aber-public' }]);
    expect(config.vars ?? {}).toEqual({});
    // Page files are static assets (free, never wake the Worker); only the data file and the private-looking paths run the Worker.
    expect(config.assets.run_worker_first).toEqual(expect.arrayContaining(['/world.json', '/api/*', '/media/*', '/mcp', '/mcp/*', '/login', '/login/*', '/healthz']));
    expect(config.assets.not_found_handling).toBe('none');
  });
});
