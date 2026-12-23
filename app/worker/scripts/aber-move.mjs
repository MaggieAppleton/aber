#!/usr/bin/env node
// Moves a whole Aber data folder (aber.db and media/) into a Worker, checks the result, or brings the data back out.
//
//   node worker/scripts/aber-move.mjs import <dataDir> --url <https://...> [--replace] [--dry-run]
//   node worker/scripts/aber-move.mjs verify <dataDir> --url <https://...>
//   node worker/scripts/aber-move.mjs export <emptyDir> --url <https://...>
//
// The admin token is read from the ABER_ADMIN_TOKEN environment variable, never from the command line.
// The source folder is only read: the database is copied with SQLite's own backup first (safe while the Node app runs),
// and media files are read as they are. No job is queued: jobs still waiting or running are left behind, and the report
// says how many. Output is counts and file names only, never note text.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const args = process.argv.slice(2);
const command = args[0];
const folder = args[1] && !args[1].startsWith('--') ? resolve(args[1]) : undefined;
const flag = name => args.includes(`--${name}`);
const option = name => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const base = (option('url') || '').replace(/\/$/, '');
const token = process.env.ABER_ADMIN_TOKEN || '';
const say = text => console.log(text);
const die = text => { console.error(`\n${text}`); process.exit(1); };

if (!['import', 'verify', 'export'].includes(command) || !folder || !base) {
  die('Usage: aber-move.mjs <import|verify|export> <folder> --url <worker address> [--replace] [--dry-run]\nSet ABER_ADMIN_TOKEN first.');
}
if (!/^https?:\/\//.test(base)) die('--url must start with https:// (or http:// for a local test).');
if (token.length < 32) die('Set ABER_ADMIN_TOKEN to the admin token (at least 32 characters).');

const SKIP = name => name === 'schema_migrations' || name.startsWith('sqlite_') || name.startsWith('_');
const LIVE_JOB = row => row.status === 'queued' || row.status === 'running';
const encode = value => Buffer.isBuffer(value) ? { $b64: value.toString('base64') } : value;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fileHash = path => new Promise((done, fail) => { const hash = createHash('sha256'); createReadStream(path).on('data', c => hash.update(c)).on('error', fail).on('end', () => done(hash.digest('hex'))); });

async function api(path, init = {}) {
  const response = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  if (!response.ok) throw new Error(`${init.method || 'GET'} ${path.split('?')[0]} -> ${response.status} ${typeof body === 'object' ? body.error || '' : ''}`.trim());
  return body;
}

/** Reads the source database through SQLite's backup into a temporary copy, so a running Node app is never disturbed. */
function readSource(dataDir) {
  const dbPath = join(dataDir, 'aber.db');
  if (!existsSync(dbPath)) die(`No aber.db in ${dataDir}`);
  const scratch = mkdtempSync(join(tmpdir(), 'aber-move-'));
  const copyPath = join(scratch, 'aber.db');
  const source = new Database(dbPath, { readonly: true, fileMustExist: true });
  const finish = () => rmSync(scratch, { recursive: true, force: true });
  try {
    return source.backup(copyPath).then(() => {
      const copy = new Database(copyPath, { readonly: true });
      try {
        const names = copy.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(t => t.name).filter(name => !SKIP(name));
        const tables = {};
        for (const name of names) tables[name] = copy.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all().map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, encode(v)])));
        const migrations = copy.prepare('SELECT id FROM schema_migrations ORDER BY id').all().map(m => m.id);
        return { tables, migrations, media: copy.prepare('SELECT path, bytes, sha256, mime FROM media ORDER BY path').all() };
      } finally { copy.close(); finish(); }
    }).finally(() => source.close());
  } catch (error) { source.close(); finish(); throw error; }
}

const hashRows = rows => sha256(JSON.stringify(rows.map(row => Object.values(row))));
const expected = tables => Object.fromEntries(Object.entries(tables).map(([name, rows]) => {
  const live = new Set((tables.jobs || []).filter(LIVE_JOB).map(row => row.id));
  const kept = name === 'jobs' ? rows.filter(row => !LIVE_JOB(row)) : name === 'agent_runs' ? rows.map(row => live.has(row.job_id) ? { ...row, job_id: null } : row) : rows;
  return [name, { count: kept.length, hash: hashRows(kept) }];
}));

async function check(source, label) {
  const manifest = await api('/api/admin/manifest');
  const want = expected(source.tables);
  let bad = 0;
  say(`\n${label}`);
  for (const [name, { count, hash }] of Object.entries(want)) {
    const same = manifest.counts[name] === count && manifest.hashes[name] === hash;
    if (!same) { bad++; say(`  MISMATCH ${name}: source ${count}, worker ${manifest.counts[name]}${manifest.counts[name] === count ? ' (same count, different content)' : ''}`); }
  }
  const total = Object.values(want).reduce((sum, t) => sum + t.count, 0);
  say(`  ${Object.keys(want).length} tables, ${total} rows: ${bad ? `${bad} differ` : 'every table matches, row for row'}`);
  const wrong = manifest.media.filter(m => !m.ok);
  const known = new Set(manifest.media.map(m => m.path));
  const absent = source.media.filter(m => !known.has(m.path));
  say(`  ${manifest.media.length} media files in the Worker: ${wrong.length ? `${wrong.length} fail their size or checksum` : 'sizes and SHA-256 all match the database'}`);
  for (const m of wrong.slice(0, 10)) say(`    ${m.path}: ${m.reason}`);
  if (absent.length) say(`  ${absent.length} media file(s) in the source are not in the Worker`);
  return !bad && !wrong.length && !absent.length;
}

async function doImport(dataDir) {
  const source = await readSource(dataDir);
  const live = (source.tables.jobs || []).filter(LIVE_JOB).length;
  say(`Source: ${Object.values(source.tables).reduce((sum, rows) => sum + rows.length, 0)} rows in ${Object.keys(source.tables).length} tables, ${source.media.length} media files`);
  for (const key of ['dumps', 'signals', 'theories', 'themes']) say(`  ${key}: ${source.tables[key]?.length ?? 0}`);
  if (live) say(`  ${live} job(s) still waiting or running are NOT moved, so nothing is processed after the move`);
  const target = await api('/api/admin/manifest');
  const unknown = source.migrations.filter(id => !target.migrations.includes(id));
  if (unknown.length) die(`The source database is newer than this Worker (${unknown.join(', ')}). Deploy the newer app first.`);
  const occupied = Object.entries(target.counts).filter(([name, n]) => name !== 'people' && n > 0).map(([name]) => name);
  if (occupied.length && !flag('replace')) die(`The Worker already holds data (${occupied.slice(0, 4).join(', ')}). Run again with --replace to overwrite it; a backup is taken first.`);
  if (flag('dry-run')) { say('\nDry run: nothing was sent.'); return; }

  const have = new Map(target.media.filter(m => m.ok).map(m => [m.path, m.sha256]));
  let sent = 0, kept = 0, bytes = 0;
  for (const m of source.media) {
    const path = join(dataDir, 'media', m.path);
    if (!existsSync(path)) die(`Media file missing in the source: ${m.path}. Nothing was moved.`);
    const actual = await fileHash(path);
    if (actual !== m.sha256) say(`  warning: ${m.path} does not match the checksum in aber.db (moved as it is)`);
    if (have.get(m.path) === actual) { kept++; continue; }
    const size = statSync(path).size;
    if (size > 95 * 1024 * 1024) die(`${m.path} is ${Math.round(size / 1048576)} MB; Cloudflare accepts at most 100 MB per request. Nothing was moved.`);
    await api(`/api/admin/media?path=${encodeURIComponent(m.path).replaceAll('%2F', '/')}&sha256=${actual}&type=${encodeURIComponent(m.mime)}`, { method: 'PUT', body: readFileSync(path), headers: { 'content-type': 'application/octet-stream' } });
    sent++; bytes += size;
  }
  say(`\nMedia: ${sent} sent (${(bytes / 1048576).toFixed(1)} MB), ${kept} already there`);
  const result = await api(`/api/admin/import${flag('replace') ? '?replace=1' : ''}`, { method: 'POST', body: JSON.stringify({ tables: source.tables }), headers: { 'content-type': 'application/json' } });
  say(`Database loaded in one step${result.safety ? ` (the previous state was saved as backup ${result.safety})` : ''}.`);
  if (result.skippedJobs) say(`  ${result.skippedJobs} unfinished job(s) skipped`);
  if (result.unfinishedDumps) say(`  ${result.unfinishedDumps} dump(s) were mid-processing in the source and will stay as they were`);
  if (!await check(source, 'Check against the source:')) die('The move did not verify. Do not switch over; run verify again or ask for help.');
  say('\nMove verified.');
}

async function doVerify(dataDir) {
  if (!await check(await readSource(dataDir), 'Check against the source:')) process.exit(1);
  say('\nVerified.');
}

async function doExport(outDir) {
  if (existsSync(join(outDir, 'aber.db'))) die(`${outDir} already has an aber.db; choose an empty folder.`);
  // Table by table in pages: one request for everything can exceed the Worker's 32 MiB limit on a real database.
  const { tables: names, media } = await api('/api/admin/export?index=1');
  const tables = {};
  for (const name of names) {
    tables[name] = [];
    for (let after = 0; after !== null;) {
      const page = await api(`/api/admin/export?table=${encodeURIComponent(name)}&after=${after}`);
      tables[name].push(...page.rows); after = page.next;
    }
  }
  mkdirSync(join(outDir, 'media'), { recursive: true, mode: 0o700 });
  const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'src', 'db', 'migrations');
  const db = new Database(join(outDir, 'aber.db'));
  try {
    db.pragma('journal_mode = WAL');
    const applied = new Date().toISOString();
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
    for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
      db.exec(readFileSync(join(migrations, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations(id,applied_at) VALUES(?,?)').run(file, applied);
    }
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      for (const [name, rows] of Object.entries(tables)) {
        db.exec(`DELETE FROM "${name}"`);
        for (const row of rows) {
          const keys = Object.keys(row);
          db.prepare(`INSERT INTO "${name}" (${keys.map(k => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
            .run(...keys.map(k => row[k] && typeof row[k] === 'object' && '$b64' in row[k] ? Buffer.from(row[k].$b64, 'base64') : row[k]));
        }
      }
    })();
    if (db.pragma('foreign_key_check').length) die('The exported data has broken links; not finishing.');
  } finally { db.close(); }
  for (const m of media) {
    const response = await fetch(`${base}/api/admin/media?path=${encodeURIComponent(m.path).replaceAll('%2F', '/')}`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) die(`Could not download ${m.path}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== m.sha256) die(`${m.path} does not match its checksum`);
    const path = join(outDir, 'media', m.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { mode: 0o600 });
  }
  say(`Exported ${Object.values(tables).reduce((sum, rows) => sum + rows.length, 0)} rows and ${media.length} media files to ${outDir}. Point the Node app at it with ABER_DATA_DIR.`);
}

try {
  if (command === 'import') await doImport(folder);
  else if (command === 'verify') await doVerify(folder);
  else await doExport(folder);
} catch (error) { die(error instanceof Error ? error.message : String(error)); }
