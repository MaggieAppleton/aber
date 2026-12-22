import { describe, it, expect } from 'vitest';
import { dohLookup, fetchArticle, fetchTransport, resolvePublicUrl } from '../shim/app-fetch-article.js';
import { publicResolver } from '../../server/src/agents/article-core.js';

const paragraph = 'This study reports a measured result with enough detail to be useful to a reader. '.repeat(10);
const page = `<html><head><title>A measured result</title></head><body><article><h1>A measured result</h1><p>${paragraph}</p></article></body></html>`;
const dns = (table: Record<string, string[]>) => (async (url: string) => {
  const u = new URL(url); const host = u.searchParams.get('name')!; const type = u.searchParams.get('type');
  if (!(host in table)) return Response.json({ Status: 3 });
  const wanted = type === 'A' ? 1 : 28;
  return Response.json({ Status: 0, Answer: table[host]!.filter(a => (a.includes(':') ? 28 : 1) === wanted).map(data => ({ type: wanted, data })) });
}) as unknown as typeof fetch;
const reply = (body: string, init: ResponseInit = {}) => async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' }, ...init });

describe('article fetch on the Worker', () => {
  it('reads a public article through fetch', async () => {
    const resolve = publicResolver(dohLookup(dns({ 'example.org': ['93.184.216.34'] })));
    const article = await fetchArticle('https://example.org/a', { resolve, transport: fetchTransport(reply(page) as typeof fetch) });
    expect(article?.title).toBe('A measured result');
    expect(article?.text).toContain(paragraph.trim());
  });
  it('refuses names that resolve to private addresses, mixed answers included, without making the request', async () => {
    let requests = 0;
    const transport = fetchTransport((async () => { requests++; return new Response(page, { headers: { 'content-type': 'text/html' } }); }) as typeof fetch);
    for (const answers of [['127.0.0.1'], ['10.0.0.5'], ['169.254.169.254'], ['93.184.216.34', '192.168.1.1'], ['::1'], ['fd00::1'], ['::ffff:7f00:1']]) {
      const resolve = publicResolver(dohLookup(dns({ 'sneaky.example.org': answers })));
      expect(await fetchArticle('https://sneaky.example.org/', { resolve, transport })).toBeNull();
    }
    expect(requests).toBe(0);
  });
  it('refuses local-looking URLs before any lookup', async () => {
    let lookups = 0;
    const resolve = publicResolver(dohLookup((async () => { lookups++; return Response.json({ Status: 0 }); }) as unknown as typeof fetch));
    for (const url of ['http://localhost/', 'http://localhost./', 'http://app.localhost/', 'http://printer.local/', 'http://metadata.internal/', 'http://intranet/', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest', 'http://user:pw@example.org/', 'http://example.org:8080/', 'ftp://example.org/', 'file:///etc/passwd']) {
      await expect(resolve(url), url).rejects.toThrow();
    }
    expect(lookups).toBe(0);
  });
  it('checks every redirect hop, and refuses when DNS cannot answer', async () => {
    const seen: string[] = [];
    const resolve = publicResolver(dohLookup(dns({ 'example.org': ['93.184.216.34'], 'evil.example.net': ['10.1.1.1'] })));
    const transport = fetchTransport((async (url: string) => { seen.push(url); return new Response(null, { status: 302, headers: { location: 'https://evil.example.net/x' } }); }) as unknown as typeof fetch);
    expect(await fetchArticle('https://example.org/', { resolve, transport })).toBeNull();
    expect(seen).toEqual(['https://example.org/']);
    const down = publicResolver(dohLookup((async () => new Response('', { status: 500 })) as unknown as typeof fetch));
    expect(await fetchArticle('https://example.org/', { resolve: down, transport })).toBeNull();
    expect(seen).toHaveLength(1);
  });
  it('follows a public redirect, ignores non-HTML, and stops at 2 MB', async () => {
    const resolve = publicResolver(dohLookup(dns({ 'example.org': ['93.184.216.34'], 'www.example.org': ['93.184.216.35'] })));
    const hop = fetchTransport((async (url: string) => url.startsWith('https://example.org')
      ? new Response(null, { status: 301, headers: { location: 'https://www.example.org/final' } })
      : new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } })) as unknown as typeof fetch);
    expect((await fetchArticle('https://example.org/', { resolve, transport: hop }))?.url).toBe('https://www.example.org/final');
    expect(await fetchArticle('https://example.org/', { resolve, transport: fetchTransport(reply(page, { headers: { 'content-type': 'application/pdf' } }) as typeof fetch) })).toBeNull();
    expect(await fetchArticle('https://example.org/', { resolve, transport: fetchTransport(reply('x'.repeat(2_100_000)) as typeof fetch) })).toBeNull();
  });
  it('the default resolver refuses private literals without any network call', async () => {
    await expect(resolvePublicUrl('http://10.0.0.1/')).rejects.toThrow('Private');
    await expect(resolvePublicUrl('http://localhost/')).rejects.toThrow('Local');
  });
});
