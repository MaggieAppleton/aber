// Stand-in for app/server/src/db/index.ts: same exports the tests use, backed by the current test DO.
import { DoDatabase } from '../src/do-sqlite.js';
import { migrate } from '../src/migrate.js';
import { currentStorage } from './harness.js';
export type Database = DoDatabase;
export { migrate };
export function createDatabase(_path = ':memory:'): DoDatabase {
  if (!currentStorage) throw new Error('createDatabase() called outside a test body or hook');
  return new DoDatabase(currentStorage);
}
