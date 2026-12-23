// Whole-database export and import, used by the move script, the scheduled backup and restore. Rows travel as JSON;
// BLOB columns are wrapped as { $b64 } so nothing is lost. Table and column names always come from the live schema,
// never from the payload, so a payload cannot name a table or column that does not exist.
import type { DoDatabase } from './do-sqlite.js';

export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;
// Tables the target owns: its own migration history, and platform internals (_cf_KV, and __miniflare_* under wrangler dev). No Aber table starts with an underscore.
const SKIP = (name: string) => name === 'schema_migrations' || name.startsWith('sqlite_') || name.startsWith('_');

export function listTables(db: DoDatabase): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(t => t.name).filter(name => !SKIP(name));
}

/** Parents before children, so rows can be inserted in order. Foreign-key cycles are left to deferred checking. */
export function tableOrder(db: DoDatabase): string[] {
  const tables = listTables(db);
  const parents = new Map(tables.map(name => [name, new Set((db.pragma(`foreign_key_list(${name})`) as { table: string }[]).map(fk => fk.table).filter(t => t !== name && tables.includes(t)))]));
  const out: string[] = [];
  const visit = (name: string, trail: string[]) => {
    if (out.includes(name) || trail.includes(name)) return;
    for (const parent of parents.get(name)!) visit(parent, [...trail, name]);
    out.push(name);
  };
  tables.forEach(name => visit(name, []));
  return out;
}

const encode = (value: unknown) => value instanceof ArrayBuffer || ArrayBuffer.isView(value)
  ? { $b64: Buffer.from(value instanceof ArrayBuffer ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).toString('base64') }
  : value;
const decode = (value: unknown) => value && typeof value === 'object' && '$b64' in value ? Buffer.from(String((value as { $b64: string }).$b64), 'base64') : value;

export function exportTables(db: DoDatabase): Tables {
  const out: Tables = {};
  for (const name of tableOrder(db)) {
    out[name] = (db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all() as Row[]).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encode(value)])));
  }
  return out;
}

/** Table names in load order, for paged export. */
export const exportIndex = (db: DoDatabase): string[] => tableOrder(db);

/**
 * One page of a table, for exports too big to cross the Durable Object boundary in one piece (the limit is 32 MiB).
 * `after` is the last rowid already received; `next` is the rowid to continue from, or null at the end.
 */
export function exportPage(db: DoDatabase, name: string, after: number, maxBytes = 8 * 1024 * 1024): { rows: Row[]; next: number | null } {
  if (!listTables(db).includes(name)) throw new Error(`Unknown table "${name}"`);
  const rows: Row[] = []; let bytes = 0, last = after;
  const found = db.prepare(`SELECT rowid AS "__rowid", * FROM "${name}" WHERE rowid > ? ORDER BY rowid LIMIT 500`).all(after) as Row[];
  for (const { __rowid, ...row } of found) {
    const encoded = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encode(value)]));
    const size = JSON.stringify(encoded).length;
    if (rows.length && bytes + size > maxBytes) return { rows, next: last };
    rows.push(encoded); bytes += size; last = Number(__rowid);
  }
  return { rows, next: found.length === 500 ? last : null };
}

export function counts(db: DoDatabase): Record<string, number> {
  return Object.fromEntries(tableOrder(db).map(name => [name, (db.prepare(`SELECT COUNT(*) n FROM "${name}"`).get() as { n: number }).n]));
}

// Rows that mean "work to do". Importing them would start model calls the moment the data lands.
const LIVE_JOB = (row: Row) => row.status === 'queued' || row.status === 'running';

export interface ImportResult { counts: Record<string, number>; skippedJobs: number; unfinishedDumps: number }

/** The first table (other than ones the schema seeds itself) that holds rows, or undefined when the target is empty. */
export function firstOccupied(db: DoDatabase): string | undefined {
  return listTables(db).find(name => name !== 'people' && (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get() !== undefined));
}

/**
 * Loads tables into the database in one transaction: either everything lands or nothing changes.
 * Without `replace` the target must be empty. With it, the target's own rows are removed first.
 */
export function importTables(db: DoDatabase, data: Tables, options: { replace?: boolean } = {}): ImportResult {
  const known = new Set(listTables(db));
  for (const name of Object.keys(data)) if (!SKIP(name) && !known.has(name)) throw new Error(`Unknown table "${name}": the source schema is newer than this Worker`);
  return db.transaction(() => {
    const occupied = firstOccupied(db);
    if (occupied && !options.replace) throw new Error(`The Worker already holds data (${occupied}). Add replace to overwrite it`);
    // The append-only triggers on stances would also block clearing them, so they are lifted for the load and put back.
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL").all() as { name: string; sql: string }[];
    db.pragma('defer_foreign_keys = ON');
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
    const order = tableOrder(db);
    for (const name of [...order].reverse()) db.exec(`DELETE FROM "${name}"`);
    const result: ImportResult = { counts: {}, skippedJobs: 0, unfinishedDumps: 0 };
    for (const name of order) {
      let rows = data[name] ?? [];
      if (name === 'jobs') { result.skippedJobs = rows.filter(LIVE_JOB).length; rows = rows.filter(row => !LIVE_JOB(row)); }
      const columns = new Set((db.pragma(`table_info(${name})`) as { name: string }[]).map(c => c.name));
      for (const row of rows) {
        const keys = Object.keys(row);
        for (const key of keys) if (!columns.has(key)) throw new Error(`Unknown column "${name}.${key}"`);
        db.prepare(`INSERT INTO "${name}" (${keys.map(k => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(k => decode(row[k])));
      }
      result.counts[name] = rows.length;
    }
    // Runs that belonged to a skipped (queued or running) job keep their cost record but lose the link, which would otherwise break.
    db.exec('UPDATE agent_runs SET job_id=NULL WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)');
    for (const trigger of triggers) db.exec(trigger.sql);
    const broken = db.pragma('foreign_key_check') as unknown[];
    if (broken.length) throw new Error(`The data breaks ${broken.length} foreign key link(s); nothing was changed`);
    result.unfinishedDumps = (db.prepare("SELECT COUNT(*) n FROM dumps WHERE status NOT IN ('done','failed')").get() as { n: number }).n;
    return result;
  })();
}

/**
 * A fingerprint per table over every value in row order, so a move can be checked for exact content, not just counts.
 * scripts/aber-move.mjs computes the same thing from the source database.
 */
export async function tableHashes(db: DoDatabase): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, rows] of Object.entries(exportTables(db))) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows.map(row => Object.values(row)))));
    out[name] = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return out;
}
