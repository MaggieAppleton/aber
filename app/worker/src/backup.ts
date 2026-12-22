// Backups to a second R2 bucket. A snapshot is the whole database as gzipped JSON plus a small manifest; media files are
// copied once each (they never change after upload) under media/<path>. Durable Object point-in-time recovery stays
// as a second line; this is the copy that lives outside the Durable Object and can be read without Aber.
import type { DoDatabase } from './do-sqlite.js';
import { counts, exportTables, importTables, type Tables } from './snapshot.js';

export const SNAPSHOT_FORMAT = 'aber-snapshot';
const KEEP_DAYS = 35;
const KEEP_MIN = 7;
const MEDIA_BUDGET_MS = 10 * 60_000;

export interface MediaEntry { path: string; bytes: number; sha256: string }
export interface Manifest {
  id: string; createdAt: string; label: string; bytes: number; sha256: string;
  counts: Record<string, number>; mediaFiles: number; mediaBytes: number; mediaCopied: number; mediaPending: number; complete: boolean;
}
interface Snapshot { format: typeof SNAPSHOT_FORMAT; version: 1; createdAt: string; tables: Tables; media: MediaEntry[] }
export interface Buckets { media: R2Bucket; backups: R2Bucket }

const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes: ArrayBuffer | Uint8Array) => hex(await crypto.subtle.digest('SHA-256', bytes as ArrayBuffer));
const gzip = (text: string) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
const gunzip = (bytes: ArrayBuffer) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
const snapshotKey = (id: string) => `snapshots/${id}/aber.json.gz`;
const manifestKey = (id: string) => `snapshots/${id}/manifest.json`;

export function mediaEntries(db: DoDatabase): MediaEntry[] {
  return db.prepare('SELECT path, bytes, sha256 FROM media ORDER BY path').all() as unknown as MediaEntry[];
}

/** Copies media files the backup bucket does not hold yet. Stops at the time budget; the next backup carries on. */
async function copyMedia(entries: MediaEntry[], { media, backups }: Buckets, deadline: number): Promise<{ copied: number; pending: number }> {
  let copied = 0, pending = 0;
  for (const entry of entries) {
    const have = await backups.head(`media/${entry.path}`);
    if (have && have.size === entry.bytes) continue;
    if (Date.now() > deadline) { pending++; continue; }
    const source = await media.get(`media/${entry.path}`);
    if (!source) { pending++; continue; }
    await backups.put(`media/${entry.path}`, source.body, { sha256: entry.sha256, httpMetadata: source.httpMetadata });
    copied++;
  }
  return { copied, pending };
}

export async function createBackup(db: DoDatabase, buckets: Buckets, options: { label?: string; media?: boolean; now?: Date } = {}): Promise<Manifest> {
  const now = options.now ?? new Date();
  const label = options.label ?? 'scheduled';
  const id = `${now.toISOString().replace(/[:.]/g, '-')}-${label}`;
  const media = mediaEntries(db);
  const snapshot: Snapshot = { format: SNAPSHOT_FORMAT, version: 1, createdAt: now.toISOString(), tables: exportTables(db), media };
  const body = await gzip(JSON.stringify(snapshot));
  const copy = options.media === false ? { copied: 0, pending: media.length } : await copyMedia(media, buckets, Date.now() + MEDIA_BUDGET_MS);
  const digest = await sha256(body);
  await buckets.backups.put(snapshotKey(id), body, { sha256: digest });
  const manifest: Manifest = {
    id, createdAt: snapshot.createdAt, label, bytes: body.byteLength, sha256: digest, counts: counts(db),
    mediaFiles: media.length, mediaBytes: media.reduce((sum, m) => sum + m.bytes, 0), mediaCopied: copy.copied, mediaPending: copy.pending, complete: copy.pending === 0,
  };
  // The manifest is written last: a snapshot without one was interrupted and is ignored.
  await buckets.backups.put(manifestKey(id), JSON.stringify(manifest));
  await prune(buckets.backups, now);
  return manifest;
}

export async function listBackups(backups: R2Bucket): Promise<Manifest[]> {
  const out: Manifest[] = [];
  let cursor: string | undefined;
  do {
    const page = await backups.list({ prefix: 'snapshots/', cursor });
    for (const object of page.objects) {
      if (!object.key.endsWith('/manifest.json')) continue;
      const file = await backups.get(object.key);
      if (file) out.push(await file.json() as Manifest);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function prune(backups: R2Bucket, now: Date) {
  const all = await listBackups(backups);
  // The newest seven are always kept, however old.
  const old = all.slice(KEEP_MIN).filter(m => now.getTime() - Date.parse(m.createdAt) > KEEP_DAYS * 86_400_000);
  for (const m of old) await backups.delete([snapshotKey(m.id), manifestKey(m.id)]);
}

export interface RestoreResult { snapshot: string; counts: Record<string, number>; mediaRestored: number; skippedJobs: number; unfinishedDumps: number; safety: string }

/** Replaces the database with a snapshot. The current state is saved first, and nothing changes if the snapshot or its media are not whole. */
export async function restoreBackup(db: DoDatabase, buckets: Buckets, id: string, options: { now?: Date } = {}): Promise<RestoreResult> {
  const manifest = await (await buckets.backups.get(manifestKey(id)))?.json() as Manifest | undefined;
  const file = await buckets.backups.get(snapshotKey(id));
  if (!manifest || !file) throw new Error(`No complete backup named ${id}`);
  const bytes = await file.arrayBuffer();
  if (await sha256(bytes) !== manifest.sha256) throw new Error('The backup file does not match its checksum; nothing was changed');
  const snapshot = JSON.parse(await gunzip(bytes)) as Snapshot;
  if (snapshot.format !== SNAPSHOT_FORMAT || snapshot.version !== 1) throw new Error('This is not an Aber backup');
  let mediaRestored = 0;
  const missing: string[] = [];
  for (const entry of snapshot.media) {
    const live = await buckets.media.head(`media/${entry.path}`);
    if (live && live.size === entry.bytes) continue;
    const kept = await buckets.backups.get(`media/${entry.path}`);
    if (!kept || kept.size !== entry.bytes) { missing.push(entry.path); continue; }
    await buckets.media.put(`media/${entry.path}`, kept.body, { sha256: entry.sha256, httpMetadata: kept.httpMetadata });
    mediaRestored++;
  }
  if (missing.length) throw new Error(`${missing.length} media file(s) are in neither bucket, for example ${missing[0]}; nothing was changed`);
  const safety = await createBackup(db, buckets, { label: 'before-restore', media: false, now: options.now });
  const loaded = importTables(db, snapshot.tables, { replace: true });
  return { snapshot: id, counts: loaded.counts, mediaRestored, skippedJobs: loaded.skippedJobs, unfinishedDumps: loaded.unfinishedDumps, safety: safety.id };
}
