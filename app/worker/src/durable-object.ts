import { DurableObject } from 'cloudflare:workers';
import { createTools } from '../../server/src/tools/index.js';
import { createChatResponse } from '../../server/src/agents/chat.js';
import { MAX_FAILURES, FAILURE_WINDOW_MS } from '../../server/src/http/auth.js';
import type { ToolLayer } from '../../server/src/agents/types.js';
import type { Job } from '../../server/src/jobs/queue.js';
import { executeJob } from '../../server/src/jobs/handlers.js';
import { DoDatabase } from './do-sqlite.js';
import { migrate } from './migrate.js';
import { asNodeDb } from './node-db.js';
import { createApi } from './api.js';
import { EventHub } from './events.js';
import { recoverStaleJobs } from '../../server/src/jobs/runner.js';
import { nextWake, runQueue, RECOVERY_CHECK_MS } from './scheduler.js';
import type { Env } from './env.js';
import { bindMedia } from './media/bucket.js';

const FAILURES_KEY = 'auth_failures';

// Test seam: lets a test make real jobs fail, and move the clock, when it runs the real alarm.
export type TestHooks = { beforeJob?: (job: Job) => void | Promise<void>; now?: () => Date };

/** One Durable Object holds the whole database. It is the only writer, so tool calls, SSE and the job queue share one process. */
export class AberDO extends DurableObject<Env> {
  readonly db: DoDatabase;
  readonly tools;
  testHooks: TestHooks = {};
  private readonly hub = new EventHub();
  private readonly api;
  private draining = false;
  private armedFor: number | undefined;
  private arming: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new DoDatabase(ctx.storage);
    bindMedia(env.MEDIA);
    ctx.blockConcurrencyWhile(async () => {
      migrate(this.db);
      // A Durable Object has one live instance, so any job still 'running' when a new one starts belonged to an
      // instance that is gone (deploy, eviction, crash). Re-queue those now instead of waiting out the stale timeout.
      recoverStaleJobs(asNodeDb(this.db), { staleAfterMs: 0 });
      await this.arm();
    });
    this.tools = createTools(asNodeDb(this.db));
    this.tools.subscribe(() => { this.hub.publish(); if (!this.draining) this.arming = this.arm(); });
    this.api = createApi(asNodeDb(this.db), this.tools as never, this.hub, ctx.storage.kv as never, body => createChatResponse(asNodeDb(this.db), this.tools as unknown as ToolLayer, body));
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.api.fetch(request);
  }

  /** Resolves once the alarm reflects the queue as of now. Only tests need to wait for it. */
  settled(): Promise<void> { return this.arming; }

  /** Point the alarm at the next job that needs work. Only writes when that moves the alarm earlier or none is set. */
  private async arm(): Promise<void> {
    const at = nextWake(asNodeDb(this.db), (this.testHooks.now ?? (() => new Date()))()).getTime();
    if (this.armedFor !== undefined && this.armedFor <= at && this.armedFor > Date.now() - 1000) return;
    const current = await this.ctx.storage.getAlarm();
    if (current !== null && current <= at && current >= Date.now() - 1000) { this.armedFor = current; return; }
    await this.ctx.storage.setAlarm(at);
    this.armedFor = at;
  }

  /** Drains due jobs. Failures are recorded on the job and retried by the queue, so the platform's own alarm retry is never needed. */
  async alarm(): Promise<void> {
    this.draining = true;
    this.armedFor = undefined;
    try {
      // If this isolate dies mid-job, this wake finds the job stale and re-queues it.
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_CHECK_MS);
      const db = asNodeDb(this.db);
      const tools = this.tools as unknown as ToolLayer;
      const { now, beforeJob } = this.testHooks;
      await runQueue(db, tools, { now, handler: beforeJob ? async job => { await beforeJob(job); await executeJob(db, tools, job, { now }); } : undefined });
    } catch (error) {
      console.error('Aber queue:', error);
    } finally {
      this.draining = false;
      await this.ctx.storage.deleteAlarm();
      await this.arm();
    }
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
