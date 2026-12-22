import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { ARTICLE_MAX_BYTES, fetchArticleWith, publicResolver, type FetchedArticle, type Resolver, type Transport } from './article-core.js';

export { isPublicAddress, type FetchedArticle } from './article-core.js';

export const resolvePublicUrl = publicResolver(host => lookup(host, { all: true }));

const requestArticle: Transport = (target, signal) => new Promise((resolve, reject) => {
  const client = target.url.protocol === 'https:' ? https : http;
  // Pin the validated DNS answer. A second DNS resolution could otherwise turn
  // a public URL into a private request between validation and connection.
  const request = client.get(target.url, {
    headers: { 'user-agent': 'Aber/1.0 (local research reader)', accept: 'text/html,application/xhtml+xml' },
    lookup: (_host, _opts, callback) => callback(null, target.address, target.family),
    signal,
  }, response => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    response.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > ARTICLE_MAX_BYTES) request.destroy(new Error('Article is larger than 2 MB'));
      else chunks.push(chunk);
    });
    response.on('error', reject);
    response.on('end', () => resolve({ status: response.statusCode ?? 0, location: response.headers.location, type: response.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf8') }));
  });
  request.on('error', reject);
});

export const fetchArticle = (value: string, options: { transport?: Transport; resolve?: Resolver } = {}): Promise<FetchedArticle | null> =>
  fetchArticleWith(value, options.resolve ?? resolvePublicUrl, options.transport ?? requestArticle);
