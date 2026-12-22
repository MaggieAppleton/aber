import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDatabase, migrate, type Database } from '../db/index.js';
import { seed } from '../seed.js';
import { createTools } from '../tools/index.js';
import { createChatResponse } from './chat.js';
import { processDump } from './jobs/process-dump.js';
import { choiceFor, tokenCost } from './models.js';
import { jevMode } from './jev.js';

vi.mock('./jobs/privacy.js', async importOriginal => ({ ...(await importOriginal<typeof import('./jobs/privacy.js')>()), assessText: async () => ({ verdict: 'clean' }) }));

let db: Database;
let tools: ReturnType<typeof createTools>;
let responses: any[];

beforeEach(() => {
  vi.stubEnv('AGENT_MODE', 'live');
  vi.stubEnv('OPENAI_API_KEY', 'offline-test');
  for (const key of ['JEV_MODE', 'JEV_PROCESS_DUMP_MODE', 'JEV_LINK_EVIDENCE_MODE', 'JEV_TRIPWIRE_MODE', 'JEV_NEAR_DUP_MODE', 'JEV_CHAT_MODE']) delete process.env[key];
  responses = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    const body = JSON.parse(String(init?.body));
    if (target.endsWith('/embeddings')) {
      return Response.json({ object: 'list', model: body.model, data: [{ object: 'embedding', index: 0, embedding: new Array(1536).fill(0.01) }], usage: { prompt_tokens: 1, total_tokens: 1 } });
    }
    responses.push(body);
    return Response.json({
      id: 'resp_test', object: 'response', created_at: 0, model: body.model, status: 'completed',
      output: [{ type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }],
      usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    });
  });
  db = createDatabase(); migrate(db); seed(db); tools = createTools(db);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('processes a dump on gpt-6.2-sol at medium effort by default', async () => {
  const dump = tools.call('captureDump', { text: 'Small studios now run local coding models for routine refactors.' }, { kind: 'person', id: 'maggie' }) as { id: string };
  await processDump(db, tools, dump.id, { articleFetcher: async () => null });
  expect(jevMode('process_dump')).toBe('off');
  expect(responses).toHaveLength(1);
  expect(responses[0].model).toBe('gpt-6.2-sol');
  expect(responses[0].reasoning).toMatchObject({ effort: 'medium' });
  const run = db.prepare("SELECT model, cost_usd FROM agent_runs WHERE job='process_dump' ORDER BY started_at DESC").get() as { model: string; cost_usd: number };
  expect(run.model).toBe('gpt-6.2-sol');
  expect(run.cost_usd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 9);
});

it('answers chat on gpt-6.2-sol at low effort', async () => {
  vi.stubEnv('JEV_CHAT_MODE', 'off');
  const response = await createChatResponse(db, tools, { messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'What should I think about next?' }] }] });
  await response.text();
  expect(responses).toHaveLength(1);
  expect(responses[0].model).toBe('gpt-6.2-sol');
  expect(responses[0].reasoning).toMatchObject({ effort: 'low' });
});

it('leaves the other jobs, prices and Jev defaults unchanged', () => {
  const sol = choiceFor('process_dump');
  expect(sol).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10, reasoningEffort: 'medium' });
  expect(choiceFor('chat')).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10, reasoningEffort: 'low' });
  expect(tokenCost('process_dump', 1_000_000, 1_000_000)).toBe(12);
  for (const job of ['link_evidence', 'tripwire', 'near_dup'] as const) {
    const choice = choiceFor(job);
    expect(choice.model).toMatchObject({ modelId: 'gpt-6-luna' });
    expect(choice).toMatchObject({ inputPerMillion: 0.1, outputPerMillion: 0.5 });
    expect(choice.reasoningEffort).toBeUndefined();
    expect(choiceFor(job, 'anthropic').model).toMatchObject({ modelId: 'claude-haiku-5-5' });
  }
  expect(choiceFor('process_dump', 'anthropic').model).toMatchObject({ modelId: 'claude-sonnet-5-5' });
  expect([jevMode('link_evidence'), jevMode('tripwire'), jevMode('near_dup'), jevMode('chat')]).toEqual(['on', 'on', 'off', 'on']);
});
