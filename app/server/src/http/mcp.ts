import type { Context } from 'hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { getObject, getDump, listDumps, selectThemes, selectTheories } from '../tools/queries.js';
import { selectSignalPage } from '../tools/signals-page.js';
import { searchMaterial } from '../tools/search-material.js';
import type { ToolRegistry } from './capture.js';

type Row = Record<string, any>;
const OWNER = 'maggie';
const KINDS = ['theme', 'theory', 'signal', 'dump', 'prototype'] as const;
const limit = z.number().int().min(1).max(200).default(50).describe('Maximum number of results');

// Reads call query functions directly. The single write is aber_capture_dump, which goes through captureDump and nothing else.
const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });
const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
// Embeddings are binary vectors that mean nothing to an agent.
const clean = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([key, value]) => key !== 'embedding' && !Buffer.isBuffer(value)));
const brief = {
  theme: (r: Row) => pick(r, ['id', 'name', 'status', 'draft', 'signals', 'theories']),
  theory: (r: Row) => pick(r, ['id', 'claim', 'status', 'draft', 'authorship', 'confidence', 'themes', 'tripwire', 'tripwireState', 'horizon']),
  signal: (r: Row) => pick(r, ['id', 'gist', 'source', 'themes', 'createdAt', 'created_at']),
  dump: (r: Row) => pick(r, ['id', 'first', 'kind', 'capturedAt', 'capturedFrom', 'status']),
  prototype: (r: Row) => pick(r, ['id', 'name', 'status', 'draft', 'theories']),
};

export function createMcpServer(db: Database.Database, tools: ToolRegistry): McpServer {
  const server = new McpServer({ name: 'aber', version: '0.1.0' }, {
    instructions: 'Aber is Maggie\'s reading and thinking notebook: dumps (raw captures) become signals (observations), grouped into themes and tested by theories (claims with a confidence only she sets). Most tools only read and search; aber_capture_dump adds a raw dump and nothing else can be changed. Start with aber_search, then aber_get for full detail.',
  });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const tool = (name: string, description: string, inputSchema: z.ZodRawShape, run: (input: any) => unknown, annotations: Record<string, boolean> = readOnly) =>
    server.registerTool(name, { description, inputSchema, annotations }, async (input: any) => {
      try { return text(run(input)); } catch (error) { return fail(error instanceof Error ? error.message : 'Request failed'); }
    });

  tool('aber_search', 'Case-insensitive text search across Maggie\'s themes, theories, signals, dumps and prototypes (names, claims, gists, bodies, dump text and transcripts). Returns brief matches with kind and id; call aber_get for full detail. Plain substring match: no model is called and nothing is spent. Dumps in the bin are excluded.', {
    query: z.string().min(1).describe('Text to look for'),
    kind: z.enum(KINDS).optional().describe('Only return this kind of object'),
    limit,
  }, ({ query, kind, limit }) => {
    const hits = searchMaterial(db, OWNER, query, Number.MAX_SAFE_INTEGER).filter(row => !row.deletedAt && (!kind || row.kind === kind));
    return hits.slice(0, limit).map(row => ({ kind: row.kind, ...(brief[row.kind as keyof typeof brief]?.(row) ?? {}) }));
  });

  tool('aber_list_themes', 'List Maggie\'s themes (broad topics she tracks), with how many signals and which theories each holds.', { limit }, ({ limit }) =>
    selectThemes(db, OWNER).slice(0, limit).map(brief.theme));

  tool('aber_list_theories', 'List Maggie\'s theories (claims she holds, with current confidence, tripwire and themes). Filter by theme or status (held, draft). Confidence is hers alone; this is a read.', {
    themeId: z.string().optional().describe('Only theories under this theme id'),
    status: z.string().optional().describe('Only this status, such as held or draft'),
    limit,
  }, ({ themeId, status, limit }) =>
    selectTheories(db, OWNER).filter(t => (!themeId || t.themes.includes(themeId)) && (!status || t.status === status)).slice(0, limit).map(brief.theory));

  tool('aber_list_signals', 'List signals (single observations or saved items), oldest first, one page at a time. Pass the previous page\'s nextCursor to continue. Optionally restrict to a time range.', {
    cursor: z.string().optional().describe('nextCursor from the previous page'),
    since: z.iso.datetime().optional().describe('Only signals created at or after this ISO time'),
    until: z.iso.datetime().optional().describe('Only signals created at or before this ISO time'),
    limit: limit.describe('Page size'),
  }, ({ cursor, since, until, limit }) => {
    const page = selectSignalPage(db, { cursor, since, until, limit }, OWNER);
    return { signals: page.ids.map(id => brief.signal(getObject(db, 'signal', id, OWNER)!)), ...page.signalPage };
  });

  tool('aber_list_dumps', 'List dumps (raw captures: text, links, voice notes), newest first. Set bin to true to list the bin instead.', {
    bin: z.boolean().default(false).describe('List binned dumps'),
    limit,
  }, ({ bin, limit }) => listDumps(db, bin, OWNER).slice(0, limit).map(brief.dump));

  tool('aber_list_prototypes', 'List prototypes (things Maggie is building or considering to test her theories), with status and linked theories.', { limit }, ({ limit }) =>
    (db.prepare('SELECT id FROM prototypes WHERE owner_id=? AND discarded_at IS NULL ORDER BY created_at,id LIMIT ?').all(OWNER, limit) as Row[])
      .map(r => brief.prototype(getObject(db, 'prototype', r.id, OWNER)!)));

  tool('aber_capture_dump', 'Add a dump to Maggie\'s Aber: her raw material, which Aber then processes into signals. Pass her words through verbatim, word for word and in her own wording: do not summarise, clean up, interpret or add your own conclusions. Put links in urls (they are fetched and read by Aber), not only in the text. Always send an idempotencyKey (a fresh UUID per idea, reused only when retrying the same call) so a retry never creates a duplicate. Text and links only; files and audio are not supported. It cannot edit, delete or retry anything. Returns the dump id and status.', {
    text: z.string().max(100_000).optional().describe('The idea or note, verbatim'),
    urls: z.array(z.string().url()).max(20).optional().describe('Links to capture with it'),
    idempotencyKey: z.string().min(8).max(100).describe('Unique per idea; repeat it to retry safely'),
    agent: z.string().max(60).optional().describe('Name of the agent or client sending this, such as Claude Code'),
  }, ({ text, urls, idempotencyKey, agent }) => {
    if (!text?.trim() && !urls?.length) throw new Error('A dump needs text or a link');
    const label = agent?.replace(/[^\p{L}\p{N} ._-]/gu, '').trim();
    const dump = tools.call('captureDump', { text, urls, from: 'shortcut', via: label ? `mcp:${label}` : 'mcp', idempotencyKey: `mcp:${idempotencyKey}` }, { kind: 'person', id: 'maggie' }) as Record<string, any>;
    return { id: dump.id, status: dump.status };
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });

  tool('aber_get', 'Read one object in full by kind and id: a theme (with its signal and theory ids), theory (claim, body, confidence history, evidence, tripwire), signal (sources, origins, evidence stances), dump (text, transcripts, what it produced) or prototype.', {
    kind: z.enum(KINDS).describe('What sort of object'),
    id: z.string().min(1).describe('Object id, as returned by search or the list tools'),
  }, ({ kind, id }) => {
    const object = kind === 'dump' ? getDump(db, id, OWNER) : getObject(db, kind, id, OWNER);
    if (!object) throw new Error(`${kind} not found: ${id}`);
    return clean(object);
  });
  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, so nothing is held between calls. */
export function mcpHandler(db: Database.Database, tools: ToolRegistry) {
  return async (c: Context) => {
    if (c.req.method !== 'POST') return c.json({ error: 'Use POST for MCP' }, 405, { Allow: 'POST' });
    // The app's origin guard skips safe methods; MCP always carries a body, so any foreign Origin is refused outright.
    const origin = c.req.header('origin');
    if (origin) {
      let allowed = false;
      try { allowed = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname); } catch {}
      if (!allowed) return c.json({ error: 'Requests must come from the local app' }, 403);
    }
    const server = createMcpServer(db, tools);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try { return await transport.handleRequest(c.req.raw); } finally { await transport.close(); await server.close(); }
  };
}
