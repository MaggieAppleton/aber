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
import { counts, exportIndex, exportPage, exportTables, importTables, tableHashes, type Tables, type ImportResult } from './snapshot.js';
import { createBackup, listBackups, mediaEntries, restoreBackup, type Buckets, type Manifest, type MediaEntry, type RestoreResult } from './backup.js';
import { hashObject } from './media/upload.js';
import { assertPublishable, buildPublicWorld } from '../../server/src/export/public-world.js';

const FAILURES_KEY = 'auth_failures';

// Test seam: lets a test make real jobs fail, and move the clock, when it runs the real alarm.
export type TestHooks = { beforeJob?: (job: Job) => void | Promise<void>; now?: () => Date; beforePublish?: () => void };
export type PublishResult = { ok: true; at: string; themes: number; theories: number; signals: number; prototypes: number } | { ok: false; reason: string; skipped?: boolean };
const PUBLIC_KEY = 'world.json';
const PUBLISHING_KEY = 'publishing';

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

  private buckets(): Buckets {
    if (!this.env.MEDIA || !this.env.BACKUPS) throw new Error('Backups are not set up: the MEDIA and BACKUPS buckets are both needed');
    return { media: this.env.MEDIA, backups: this.env.BACKUPS };
  }

  // Everything below is reached only through the front Worker's /api/admin routes, which need ABER_ADMIN_TOKEN, and the cron trigger.

  /** What the Worker holds, for checking a move: row counts, and each media file checked against its recorded size and SHA-256. */
  async adminManifest(): Promise<{ counts: Record<string, number>; hashes: Record<string, string>; migrations: string[]; media: (MediaEntry & { ok: boolean; reason?: string })[] }> {
    const media: (MediaEntry & { ok: boolean; reason?: string })[] = [];
    for (const entry of mediaEntries(this.db)) {
      try {
        const found = await hashObject(`media/${entry.path}`);
        const ok = found.bytes === entry.bytes && found.sha256 === entry.sha256;
        media.push({ ...entry, ok, ...(ok ? {} : { reason: 'size or checksum differs' }) });
      } catch { media.push({ ...entry, ok: false, reason: 'file is missing from storage' }); }
    }
    const migrations = (this.db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: string }[]).map(row => row.id);
    return { counts: counts(this.db), hashes: await tableHashes(this.db), migrations, media };
  }

  /** Loads a whole data set in one step: all of it lands or none. A safety backup is taken first when overwriting. */
  async adminImport(tables: Tables, replace: boolean): Promise<ImportResult & { safety?: string }> {
    let safety: string | undefined;
    if (replace && this.env.BACKUPS && this.env.MEDIA) safety = (await createBackup(this.db, this.buckets(), { label: 'before-import', media: false })).id;
    return { ...importTables(this.db, tables, { replace }), ...(safety ? { safety } : {}) };
  }

  /** Every table as JSON, for taking the data back out (see scripts/aber-move.mjs export). */
  adminExportIndex(): { tables: string[]; media: MediaEntry[] } { return { tables: exportIndex(this.db), media: mediaEntries(this.db) }; }
  adminExportPage(name: string, after: number, maxBytes: number) { return exportPage(this.db, name, after, maxBytes); }
  adminExport(): { tables: Tables; media: MediaEntry[] } { return { tables: exportTables(this.db), media: mediaEntries(this.db) }; }

  backupNow(label = 'manual'): Promise<Manifest> { return createBackup(this.db, this.buckets(), { label }); }
  async backupList(): Promise<Manifest[]> { return listBackups(this.buckets().backups); }
  restore(id: string): Promise<RestoreResult> { return restoreBackup(this.db, this.buckets(), id); }

  // The public copy. Publishing is off until Maggie switches it on (the move step), then it runs every night. A refused or
  // failed export never touches the copy that is already there.
  async publishNow(): Promise<PublishResult> {
    const bucket = this.env.PUBLIC_SITE;
    if (!bucket) return { ok: false, reason: 'No PUBLIC_SITE bucket is set up' };
    try {
      this.testHooks.beforePublish?.();
      const db = asNodeDb(this.db);
      const world = buildPublicWorld(db);
      const json = assertPublishable(db, world);
      const at = new Date().toISOString();
      const counts = { themes: world.themes.length, theories: world.theories.length, signals: world.signals.length, prototypes: world.prototypes.length };
      await bucket.put(PUBLIC_KEY, json, { httpMetadata: { contentType: 'application/json' }, customMetadata: { at, ...Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, String(v)])) } });
      return { ok: true, at, ...counts };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'Publish failed' };
    }
  }
  /** What the nightly cron calls. */
  async publishNightly(): Promise<PublishResult> {
    if (!this.ctx.storage.kv.get<boolean>(PUBLISHING_KEY)) return { ok: false, skipped: true, reason: 'Publishing is switched off' };
    return this.publishNow();
  }
  /** On: publish now and then every night (stays off if the first publish fails). Off: take the copy down and stop. */
  async publishSwitch(on: boolean): Promise<PublishResult | { ok: true }> {
    if (on) {
      const result = await this.publishNow();
      if (result.ok) this.ctx.storage.kv.put(PUBLISHING_KEY, true);
      return result;
    }
    this.ctx.storage.kv.put(PUBLISHING_KEY, false);
    await this.env.PUBLIC_SITE?.delete(PUBLIC_KEY);
    return { ok: true };
  }
  async publishStatus(): Promise<{ enabled: boolean; published: boolean; at?: string; counts?: Record<string, string> }> {
    const enabled = !!this.ctx.storage.kv.get<boolean>(PUBLISHING_KEY);
    const head = await this.env.PUBLIC_SITE?.head(PUBLIC_KEY);
    const { at, ...counts } = head?.customMetadata ?? {};
    return { enabled, published: !!head, ...(head ? { at, counts } : {}) };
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
