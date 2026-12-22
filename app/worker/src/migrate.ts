import type { DoDatabase } from './do-sqlite.js';
import { MIGRATIONS } from './generated/migrations.js';

// Same algorithm as server/src/db/index.ts migrate(), with the SQL files bundled at build time.
export function migrate(db: DoDatabase): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
  for (const [file, sql] of MIGRATIONS) {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE id=?').get(file)) continue;
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(id,applied_at) VALUES(?,?)').run(file, new Date().toISOString());
    })();
  }
}
