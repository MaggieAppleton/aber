import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertPublishable, buildPublicWorld, type PublicWorld } from './public-world.js';

export { buildPublicWorld, assertPublishable, type PublicWorld };

/** Reads a consistent copy of the data dir's database and never writes to the original. */
export async function readPublicWorld(dataDir: string): Promise<PublicWorld> {
  const temp = mkdtempSync(join(tmpdir(), 'aber-public-'));
  const source = new Database(resolve(dataDir, 'aber.db'), { readonly: true, fileMustExist: true });
  try {
    const copy = join(temp, 'aber.db');
    await source.backup(copy);
    const db = new Database(copy, { readonly: true });
    try { const world = buildPublicWorld(db); assertPublishable(db, world); return world; } finally { db.close(); }
  } finally { source.close(); rmSync(temp, { recursive: true, force: true }); }
}
