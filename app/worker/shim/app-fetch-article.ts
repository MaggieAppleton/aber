// Stand-in for server/src/agents/fetch-article.ts in the bundled Worker. Workers cannot pin a connection to an address
// (node:http ignores `lookup` there), so safety rests on three layers: the same URL and address rules as the Node app,
// a DNS-over-HTTPS answer that must be entirely public, and Cloudflare's own refusal to connect Workers to private ranges.
// Every redirect hop is checked again, and any doubt (including a DNS outage) means no article, never an unchecked fetch.
import { ARTICLE_MAX_BYTES, fetchArticleWith, publicResolver, type FetchedArticle, type Lookup, type Resolver, type Transport } from '../../server/src/agents/article-core.js';

export { isPublicAddress } from '../../server/src/agents/article-core.js';
export type { FetchedArticle };

const DOH = 'https://cloudflare-dns.com/dns-query';
type Answer = { type: number; data: string };

export const dohLookup = (doh = fetch): Lookup => async host => {
  const ask = async (type: 'A' | 'AAAA') => {
    const response = await doh(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('DNS lookup failed');
    const body = await response.json() as { Status: number; Answer?: Answer[] };
    // NXDOMAIN (3) is an answer; anything else that is not success means we cannot tell, so refuse.
    if (body.Status !== 0 && body.Status !== 3) throw new Error('DNS lookup failed');
    return (body.Answer ?? []).filter(answer => answer.type === (type === 'A' ? 1 : 28)).map(answer => ({ address: answer.data, family: type === 'A' ? 4 : 6 }));
  };
  const [v4, v6] = await Promise.all([ask('A'), ask('AAAA')]);
  return [...v4, ...v6];
};

export const resolvePublicUrl: Resolver = publicResolver(dohLookup());

export const fetchTransport = (doFetch: typeof fetch = fetch): Transport => async (target, signal) => {
  const response = await doFetch(target.url.href, { redirect: 'manual', signal, headers: { 'user-agent': 'Aber/1.0 (research reader)', accept: 'text/html,application/xhtml+xml' } });
  const meta = { status: response.status, location: response.headers.get('location') ?? undefined, type: response.headers.get('content-type') ?? '' };
  if (response.status !== 200 || !response.body) { await response.body?.cancel(); return { ...meta, body: '' }; }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, body = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > ARTICLE_MAX_BYTES) { await reader.cancel(); throw new Error('Article is larger than 2 MB'); }
    body += decoder.decode(value, { stream: true });
  }
  return { ...meta, body: body + decoder.decode() };
};

export const fetchArticle = (value: string, options: { transport?: Transport; resolve?: Resolver } = {}): Promise<FetchedArticle | null> =>
  fetchArticleWith(value, options.resolve ?? resolvePublicUrl, options.transport ?? fetchTransport());
