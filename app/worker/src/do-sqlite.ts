// Thin better-sqlite3 look-alike over a SQLite-backed Durable Object's synchronous SQL API.
// Covers only the surface Aber uses: prepare().run/get/all, exec, transaction, pragma.
export type Bind = unknown;
type Row = Record<string, unknown>;

const toBinding = (value: unknown): unknown => {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  return value; // Buffer/Uint8Array/ArrayBuffer pass straight through
};

// SQL API returns BLOBs as ArrayBuffer; better-sqlite3 (and Aber's Buffer.isBuffer checks) expect Buffer.
const fromRow = (row: Row): Row => {
  for (const key in row) if (row[key] instanceof ArrayBuffer) row[key] = Buffer.from(row[key] as ArrayBuffer);
  return row;
};

// Rewrites @name placeholders to ? and orders the values. Only used for the one named-parameter call site.
function named(sql: string, values: Row): { sql: string; args: unknown[] } {
  const args: unknown[] = [];
  const out = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name) => {
    if (!(name in values)) throw new RangeError(`Missing named parameter "${name}"`);
    args.push(values[name]);
    return '?';
  });
  return { sql: out, args };
}

export class Statement {
  constructor(private sql: SqlStorage, private text: string) {}
  private cursor(params: unknown[]) {
    let text = this.text;
    let args = params;
    if (params.length === 1 && params[0] && typeof params[0] === 'object' && !ArrayBuffer.isView(params[0]) && !(params[0] instanceof ArrayBuffer) && !Array.isArray(params[0])) {
      ({ sql: text, args } = named(text, params[0] as Row));
    } else if (params.length === 1 && Array.isArray(params[0])) args = params[0];
    return this.sql.exec(text, ...args.map(toBinding));
  }
  run(...params: Bind[]) {
    const cursor = this.cursor(params);
    cursor.toArray();
    // rowsWritten includes index writes, so it is not better-sqlite3's `changes`; Aber never reads it.
    return { changes: cursor.rowsWritten, lastInsertRowid: 0 };
  }
  get(...params: Bind[]): Row | undefined {
    const rows = this.cursor(params).toArray();
    return rows[0] ? fromRow(rows[0] as Row) : undefined;
  }
  all(...params: Bind[]): Row[] {
    return (this.cursor(params).toArray() as Row[]).map(fromRow);
  }
}

export class DoDatabase {
  constructor(private storage: DurableObjectStorage) {}
  private get sql() { return this.storage.sql; }
  prepare(text: string) { return new Statement(this.sql, text); }
  exec(text: string) { this.sql.exec(text).toArray(); return this; }
  // transactionSync nests (inner calls join the outer transaction) and rolls back on throw.
  transaction<Args extends unknown[], R>(fn: (...args: Args) => R): (...args: Args) => R {
    return (...args) => this.storage.transactionSync(() => fn(...args));
  }
  // The DO sandbox refuses journal_mode, busy_timeout and integrity_check (SQLITE_AUTH); foreign_keys is
  // already ON and storage is durable and single-writer, so the first two are no-ops here.
  pragma(text: string): Row[] {
    const name = text.split(/[\s=(]/)[0]!.toLowerCase();
    if (name === 'journal_mode' || name === 'busy_timeout') return [];
    if (name === 'integrity_check') return this.sql.exec('PRAGMA quick_check').toArray().map(r => ({ integrity_check: r.quick_check })) as Row[];
    return this.sql.exec(`PRAGMA ${text}`).toArray() as Row[];
  }
  close() {}
}
