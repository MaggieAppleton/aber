/* The public, read-only Aber. Its only data is world.json in the aber-public bucket, written by the private Worker's
   nightly job. This Worker has no other binding: no database, no media, no backups, no secrets, no way to write.
   The pages are static assets, which the platform serves without running this code. */
interface Env {
  PUBLIC_SITE: R2Bucket;
}

const WORLD = 'world.json';
// How long an edge location keeps the file before asking the bucket again. Bounds R2 reads, and how long a takedown can take to show.
const EDGE_SECONDS = 300;
const notFound = () => new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

async function world(request: Request, ctx: ExecutionContext, bucket: R2Bucket): Promise<Response> {
  const edge = typeof caches === 'undefined' ? undefined : (caches as unknown as { default: Cache }).default;
  const key = new Request(new URL(`/${WORLD}`, request.url).href);
  let stored = await edge?.match(key);
  if (!stored) {
    const object = await bucket.get(WORLD);
    if (!object) return new Response('{"error":"Nothing is published"}', { status: 404, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    stored = new Response(object.body, { headers: { 'Content-Type': 'application/json', ETag: object.httpEtag, 'Cache-Control': `public, max-age=${EDGE_SECONDS}` } });
    if (edge) { ctx.waitUntil(edge.put(key, stored.clone())); }
  }
  const headers = new Headers(stored.headers);
  headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (request.headers.get('If-None-Match') === headers.get('ETag')) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : stored.body, { headers });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Read only', { status: 405, headers: { Allow: 'GET, HEAD' } });
    if (new URL(request.url).pathname === `/${WORLD}`) return world(request, ctx, env.PUBLIC_SITE);
    // Only the paths named in wrangler.jsonc's run_worker_first reach this code, and they are the data file and the private app's routes. The last do not exist here.
    return notFound();
  },
} satisfies ExportedHandler<Env>;
