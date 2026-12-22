import { DurableObject } from 'cloudflare:workers';
import { createTools } from '../../server/src/tools/index.js';
import { MAX_FAILURES, FAILURE_WINDOW_MS } from '../../server/src/http/auth.js';
import { DoDatabase } from './do-sqlite.js';
import { migrate } from './migrate.js';
import { asNodeDb } from './node-db.js';
import { createApi } from './api.js';
import { EventHub } from './events.js';
import type { Env } from './env.js';

const FAILURES_KEY = 'auth_failures';

/** One Durable Object holds the whole database. It is the only writer, so tool calls and SSE share one process. */
export class AberDO extends DurableObject<Env> {
  readonly db: DoDatabase;
  private readonly hub = new EventHub();
  private readonly api;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new DoDatabase(ctx.storage);
    ctx.blockConcurrencyWhile(async () => migrate(this.db));
    const tools = createTools(asNodeDb(this.db));
    tools.subscribe(() => this.hub.publish());
    this.api = createApi(asNodeDb(this.db), tools as never, this.hub);
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.api.fetch(request);
  }

  // Failed-login counter for the front Worker's rate limit. Kept here so it is shared by every isolate and survives restarts.
  private recentFailures(now: number): number[] {
    return (this.ctx.storage.kv.get<number[]>(FAILURES_KEY) ?? []).filter(at => now - at < FAILURE_WINDOW_MS);
  }
  authLimited(now: number): boolean { return this.recentFailures(now).length >= MAX_FAILURES; }
  authRecordFailure(now: number): void {
    this.ctx.storage.kv.put(FAILURES_KEY, [...this.recentFailures(now), now]);
  }
}
