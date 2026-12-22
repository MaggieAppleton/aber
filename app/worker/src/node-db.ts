import type BetterSqlite3 from 'better-sqlite3';
import type { DoDatabase } from './do-sqlite.js';

// The shared server code is typed against better-sqlite3. DoDatabase implements the part of it that Aber uses
// (prepare/get/all/run, exec, transaction, pragma); this is the one place that claims the rest.
export const asNodeDb = (db: DoDatabase) => db as unknown as BetterSqlite3.Database;
