import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, readdirSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ulid } from 'ulid';
import { createDatabase, type Database } from '../server/src/db/index.js';
import { insert, normaliseUrl, type Row, type ToolContext } from '../server/src/tools/core.js';

/* One-off import of a Next Notes export. It writes rows directly (no tool calls, so no jobs are queued and no model or
   network is touched) but goes through the shared `insert` helper so owner, actor and timestamp columns match the tools. */

export type ImportOptions = {
  exportPath: string;
  dataDir: string;
  logDir?: string;
  privacyPath?: string;
  theoryIds?: string[];
  /** Theories that are agent hypotheses, not Maggie's theses: they keep their exported status. Defaults to those the export's unmapped list calls hypotheses. */
  hypothesisIds?: string[];
  provenancePath?: string;
  standing?: string[];
  excludePrivate?: boolean;
  /** 'held' makes every imported non-hypothesis theory held (the default); 'exported' keeps the exported status. */
  status?: 'held' | 'exported';
  videos?: 'file' | 'skip';
  dryRun?: boolean;
  allowRealDataDir?: boolean;
  now?: () => Date;
  sample?: number;
};

type Item = { type: string; id: string; reason: string };
export type Report = {
  dryRun: boolean; target: string; importedAt: string;
  counts: Record<string, { inExport: number; imported: number; alreadyThere: number; skipped: number }>;
  skipped: Item[]; derivedDates: Item[]; dropped: Item[]; unholdable: Item[]; mismatches: string[];
  privacy: { id: string; type: string; reason?: string; imported: boolean; publicIfImported: boolean }[];
  sample: Record<string, Row[]>; logFile: string | null; idMap: Record<string, Record<string, string>>;
  consequences: string[];
};

const ACTOR = 'person:maggie';
const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic', '.heif': 'image/heic', '.avif': 'image/avif' } as Record<string, string>;
const VIDEO = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/x-m4v', '.mkv': 'video/x-matroska' } as Record<string, string>;
const FILE_EXT = { '.pdf': 'application/pdf', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg' } as Record<string, string>;

function sniffMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) return 'image/heic';
    if (brand === 'avif') return 'image/avif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (['M4A ', 'M4B '].includes(brand)) return 'audio/mp4';
    return 'video/mp4';
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  return undefined;
}
const isRecord = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string' && v !== '' ? v : undefined;
const arr = (v: unknown): any[] => Array.isArray(v) ? v : [];

export function isoDate(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const value = /^\d{4}-\d\d-\d\d$/.test(v) ? `${v}T00:00:00.000Z` : v;
  if (!/^\d{4}-\d\d-\d\dT/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}
const earliest = (dates: (string | undefined)[]) => dates.filter(Boolean).sort()[0];

function guardTarget(dataDir: string, allowReal: boolean) {
  const target = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const real = resolve(homedir(), 'aber-data');
  const realResolved = existsSync(real) ? realpathSync(real) : real;
  if ((target === realResolved || target.startsWith(realResolved + '/')) && !allowReal) {
    throw new Error('Refusing to write to ~/aber-data without --allow-real-data-dir');
  }
  if (!existsSync(resolve(target, 'aber.db'))) throw new Error(`No aber.db in ${target}`);
  return target;
}

function assertMigrated(db: Database) {
  const applied = new Set((db.prepare('SELECT id FROM schema_migrations').all() as Row[]).map(r => r.id));
  const directory = resolve(dirname(new URL(import.meta.url).pathname), '../server/src/db/migrations');
  const pending = readdirSync(directory).filter(f => f.endsWith('.sql') && !applied.has(f));
  if (pending.length) throw new Error(`Target database is missing migrations (${pending.join(', ')}); run db:migrate first`);
}

function readPrivacy(path: string | undefined): { id: string; kind?: string; reason?: string }[] {
  if (!path) return [];
  const out: { id: string; kind?: string; reason?: string }[] = [];
  const walk = (value: unknown, kind?: string) => {
    if (typeof value === 'string') { out.push({ id: value, kind }); return; }
    if (Array.isArray(value)) { value.forEach(v => walk(v, kind)); return; }
    if (!isRecord(value)) return;
    const id = str(value.id) ?? str(value.itemId) ?? str(value.name);
    if (id && value.private === false) return;
    if (id) { out.push({ id, kind: str(value.kind) ?? str(value.type) ?? kind, reason: str(value.reason) ?? str(value.why) }); return; }
    for (const [key, v] of Object.entries(value)) walk(v, key.replace(/s$/, ''));
  };
  walk(JSON.parse(readFileSync(path, 'utf8')));
  return out;
}

type MediaRef = { path: string; kind?: string };
type Plan = { sourcePath: string; mediaId: string; relPath: string; mime: string; bytes: number; sha256: string; kind: 'image' | 'file' };

export async function importNextNotes(options: ImportOptions): Promise<Report> {
  const target = guardTarget(options.dataDir, !!options.allowRealDataDir);
  const now = (options.now ?? (() => new Date()))();
  const importedAt = now.toISOString();
  const exportPath = resolve(options.exportPath);
  const data = JSON.parse(readFileSync(exportPath, 'utf8'));
  if (!isRecord(data)) throw new Error('Export must be a JSON object');
  const mismatches: string[] = [];
  const known = ['dumps', 'signals', 'themes', 'theories', 'evidence', 'unmapped'];
  for (const key of Object.keys(data)) if (!known.includes(key)) mismatches.push(`Unexpected top-level key: ${key}`);
  for (const key of known) if (data[key] !== undefined && !Array.isArray(data[key])) mismatches.push(`${key} is not an array`);
  const dumps = arr(data.dumps).filter(isRecord), signals = arr(data.signals).filter(isRecord), themes = arr(data.themes).filter(isRecord);
  let theories = arr(data.theories).filter(isRecord);
  const evidence = arr(data.evidence).filter(isRecord);
  const unknownFields = (label: string, rows: Row[], allowed: string[]) => {
    const extra = new Set<string>(); for (const row of rows) for (const key of Object.keys(row)) if (!allowed.includes(key)) extra.add(key);
    if (extra.size) mismatches.push(`${label} has fields the format does not list: ${[...extra].sort().join(', ')}`);
  };
  unknownFields('dumps', dumps, ['id', 'text', 'capturedAt', 'origin', 'originRef', 'media']);
  unknownFields('signals', signals, ['id', 'gist', 'note', 'createdAt', 'dumpIds', 'themes', 'sources', 'media']);
  unknownFields('theories', theories, ['id', 'claim', 'body', 'createdAt', 'status', 'retireReason', 'authorship', 'themes', 'horizon', 'tripwire', 'confidence', 'follows', 'rivals', 'standing']);
  unknownFields('evidence', evidence, ['signalId', 'theoryId', 'stance', 'note']);

  const counts: Report['counts'] = {};
  for (const [type, rows] of Object.entries({ dump: dumps, signal: signals, theme: themes, theory: theories, evidence, stance: [], media: [] }) as [string, Row[]][]) counts[type] = { inExport: rows.length, imported: 0, alreadyThere: 0, skipped: 0 };
  const skipped: Item[] = [], derivedDates: Item[] = [], dropped: Item[] = [], unholdable: Item[] = [];
  const skip = (type: string, id: string, reason: string) => { counts[type].skipped++; skipped.push({ type, id, reason }); };
  const drop = (type: string, id: string, reason: string) => dropped.push({ type, id, reason });
  const derived = (type: string, id: string, reason: string) => derivedDates.push({ type, id, reason });

  // Selection of theories: by id and/or standing, default all.
  if (options.standing?.length) {
    if (!theories.some(t => 'standing' in t)) throw new Error('--standing was given but the export has no "standing" field on theories');
    theories = theories.filter(t => options.standing!.includes(String(t.standing)));
  }
  if (options.theoryIds?.length) theories = theories.filter(t => options.theoryIds!.includes(String(t.id)));
  const filteredTheoryIds = new Set(theories.map(t => String(t.id)));
  const filtered = !!(options.standing?.length || options.theoryIds?.length);
  if (filtered) counts.theory.skipped += counts.theory.inExport - theories.length;
  if (filtered) for (const t of arr(data.theories).filter(isRecord)) if (!filteredTheoryIds.has(String(t.id))) skipped.push({ type: 'theory', id: String(t.id), reason: 'not selected by filter' });

  // Privacy flags: reported always; only an exclusion if asked.
  const flags = readPrivacy(options.privacyPath ?? (existsSync(resolve(dirname(exportPath), 'privacy-flags.json')) ? resolve(dirname(exportPath), 'privacy-flags.json') : undefined));
  const typeOf = (id: string) => dumps.some(d => d.id === id) ? 'dump' : signals.some(s => s.id === id) ? 'signal' : arr(data.theories).some((t: Row) => t?.id === id) ? 'theory' : themes.some(t => t.name === id) ? 'theme' : 'unknown';
  const flagged = new Set(flags.map(f => f.id));
  const hypotheses = new Set<string>(options.hypothesisIds ?? arr(data.unmapped).filter(u => isRecord(u) && /hypothes/i.test(String(u.why)) && typeof u.item === 'string').map(u => String(u.item)));
  const notFollows = new Set(arr(data.unmapped).filter(u => isRecord(u) && /only records which note it sits in/.test(String(u.why))).map(u => String(u.item)));
  const excluded = (id: string) => !!options.excludePrivate && flagged.has(id);

  const media = new Map<string, Plan>();
  const exportDir = dirname(exportPath);
  const planMedia = (owner: Item, refs: unknown): Plan[] => {
    const plans: Plan[] = [];
    for (const raw of arr(refs)) {
      const ref: MediaRef | undefined = typeof raw === 'string' ? { path: raw } : isRecord(raw) && str(raw.path) ? raw as MediaRef : undefined;
      counts.media.inExport++;
      if (!ref) { counts.media.skipped++; unholdable.push({ ...owner, reason: 'media reference has no path' }); continue; }
      const source = resolve(exportDir, ref.path);
      const ext = extname(source).toLowerCase();
      if (!existsSync(source) || !statSync(source).isFile()) { counts.media.skipped++; unholdable.push({ ...owner, reason: `media file missing: ${ref.path}` }); continue; }
      const bytes = readFileSync(source);
      const mime = sniffMime(bytes) ?? IMAGE[ext] ?? VIDEO[ext] ?? FILE_EXT[ext];
      if (!mime) { counts.media.skipped++; unholdable.push({ ...owner, reason: `unknown media type: ${ref.path}` }); continue; }
      const video = mime.startsWith('video/');
      if (video && options.videos === 'skip') { counts.media.skipped++; unholdable.push({ ...owner, reason: `video left out (--videos skip): ${ref.path}` }); continue; }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const mediaId = `nn-media-${sha256.slice(0, 24)}`;
      let plan = media.get(mediaId);
      if (!plan) {
        plan = { sourcePath: source, mediaId, relPath: '', mime, bytes: bytes.length, sha256, kind: mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : 'file' };
        media.set(mediaId, plan);
      }
      plans.push(plan);
    }
    return plans;
  };

  const db = createDatabase(resolve(target, 'aber.db'));
  const copied: string[] = [];
  const idMap: Report['idMap'] = { dump: {}, signal: {}, theme: {}, theory: {}, media: {} };
  const sample: Report['sample'] = {};
  const privacyReport: Report['privacy'] = [];
  const consequences: string[] = [];
  let logFile: string | null = null;
  try {
    assertMigrated(db);
    const jobsBefore = (db.prepare('SELECT COUNT(*) n FROM jobs').get() as Row).n;
    const runsBefore = (db.prepare('SELECT COUNT(*) n FROM agent_runs').get() as Row).n;
    const exists = (table: string, id: string) => !!db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id);
    const ctx: ToolContext = { db, actor: { kind: 'person', id: 'maggie' } as any, ownerId: 'maggie', now: importedAt, tool: 'importNextNotes' };
    const event = (kind: string, id: string, after: Row, dumpId?: string) => insert(ctx, 'events', { at: importedAt, actor: 'system:import-next-notes', tool: 'importNextNotes', object_kind: kind, object_id: id, before_json: null, after_json: JSON.stringify(after), dump_id: dumpId ?? null, id: ulid() });
    const rows = (table: string, id: string) => db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Row;

    // Validate everything and plan media before anything is written.
    const dumpIds = new Set<string>(), signalIds = new Set<string>();
    const dumpPlans = new Map<string, Plan[]>();
    const validDumps: Row[] = [];
    for (const d of dumps) {
      const id = str(d.id);
      if (!id) { skip('dump', '(no id)', 'missing id'); continue; }
      if (dumpIds.has(id)) { skip('dump', id, 'duplicate id in export'); continue; }
      dumpIds.add(id);
      if (excluded(id)) { skip('dump', id, 'flagged private and --exclude-private set'); continue; }
      if (typeof d.text !== 'string') { skip('dump', id, 'missing text'); continue; }
      validDumps.push(d);
    }
    const keptDumpIds = new Set(validDumps.map(d => String(d.id)));
    const keptSignals: Row[] = [];
    for (const s of signals) {
      const id = str(s.id);
      if (!id) { skip('signal', '(no id)', 'missing id'); continue; }
      if (signalIds.has(id)) { skip('signal', id, 'duplicate id in export'); continue; }
      signalIds.add(id);
      if (excluded(id)) { skip('signal', id, 'flagged private and --exclude-private set'); continue; }
      if (!str(s.gist)) { skip('signal', id, 'missing gist'); continue; }
      keptSignals.push(s);
    }
    const signalDumpDate = (s: Row) => earliest(arr(s.dumpIds).map(i => isoDate(dumps.find(d => d.id === i)?.capturedAt)));
    const dumpSignalDate = (d: Row) => earliest(keptSignals.filter(s => arr(s.dumpIds).includes(d.id)).map(s => isoDate(s.createdAt)));

    // Media: dump-level references, plus signal-level ones attach to the signal's first origin dump. When the export has no
    // media fields, the paths it lists under "unmapped" that say which dump or signal they belong to are used.
    const unmapped = arr(data.unmapped).filter(isRecord);
    const mediaExt = /\.(png|jpe?g|webp|gif|heic|heif|avif|mp4|mov|webm|m4v|pdf)$/i;
    const unmappedMedia = unmapped.filter(u => typeof u.item === 'string' && mediaExt.test(u.item));
    const unmappedDump = new Map<string, string[]>(), unmappedSignal = new Map<string, string[]>();
    for (const u of unmappedMedia) {
      const why = String(u.why ?? '');
      const dumpRef = /screenshot attached to dump (\S+)/.exec(why);
      const signalRefs = [...why.matchAll(/signal (\w+)/g)].map(m => m[1]);
      if (/^belongs to /.test(why) && signalRefs.length) for (const id of signalRefs) unmappedSignal.set(id, [...(unmappedSignal.get(id) ?? []), u.item]);
      else if (dumpRef) unmappedDump.set(dumpRef[1], [...(unmappedDump.get(dumpRef[1]) ?? []), u.item]);
      else { counts.media.inExport++; counts.media.skipped++; unholdable.push({ type: 'media', id: u.item, reason: /^belongs to/.test(why) ? `belongs to a note, not a dump or signal: ${why}` : /reference library/.test(why) ? 'not attached to any dump or signal (reference library)' : why }); }
    }
    if (unmappedMedia.length) mismatches.push(`media is not on dumps or signals; ${unmappedMedia.length} media paths were found in "unmapped" (${unmappedDump.size ? [...unmappedDump.values()].flat().length : 0} on dumps, ${[...unmappedSignal.values()].flat().length} on signals)`);
    for (const d of validDumps) dumpPlans.set(String(d.id), planMedia({ type: 'dump', id: String(d.id), reason: '' }, [...arr(d.media), ...(unmappedDump.get(String(d.id)) ?? [])]));
    for (const s of keptSignals) {
      const refs = [...arr(s.media), ...(unmappedSignal.get(String(s.id)) ?? [])]; if (!refs.length) continue;
      const home = arr(s.dumpIds).find(i => keptDumpIds.has(i));
      const plans = planMedia({ type: 'signal', id: String(s.id), reason: '' }, refs);
      if (!home) { for (const p of plans) { counts.media.skipped++; unholdable.push({ type: 'signal', id: String(s.id), reason: `media has no origin dump to attach to: ${basename(p.sourcePath)}` }); } continue; }
      dumpPlans.set(home, [...(dumpPlans.get(home) ?? []), ...plans]);
      drop('signal', String(s.id), `signal media attached to its origin dump ${home} (signals hold no attachments)`);
    }

    // Copy files first (deterministic names, so a re-run reuses them); removed again if the transaction fails.
    const mediaRows: Plan[] = [];
    if (!options.dryRun) {
      const month = importedAt.slice(0, 7).replace('-', '/');
      for (const plan of media.values()) {
        const existing = db.prepare('SELECT path FROM media WHERE id=?').get(plan.mediaId) as Row | undefined;
        if (existing) { plan.relPath = existing.path; continue; }
        plan.relPath = `${month}/${plan.mediaId}${extname(plan.sourcePath).toLowerCase()}`;
        const out = resolve(target, 'media', plan.relPath);
        mkdirSync(dirname(out), { recursive: true });
        if (!existsSync(out)) { copyFileSync(plan.sourcePath, out); copied.push(out); }
        mediaRows.push(plan);
      }
    } else for (const plan of media.values()) { plan.relPath = `${importedAt.slice(0, 7).replace('-', '/')}/${plan.mediaId}${extname(plan.sourcePath).toLowerCase()}`; if (!exists('media', plan.mediaId)) mediaRows.push(plan); }

    const keptTheories = new Set<string>();
    const rollback = new Error('dry-run');
    const run = db.transaction(() => {
      // Dumps
      for (const d of validDumps) {
        const nnId = String(d.id), id = `nn-${nnId}`;
        idMap.dump[nnId] = id;
        if (exists('dumps', id)) { counts.dump.alreadyThere++; continue; }
        let at = isoDate(d.capturedAt);
        if (!at) {
          at = dumpSignalDate(d);
          if (at) derived('dump', nnId, 'capturedAt missing; used the earliest linked signal createdAt'); else { at = importedAt; derived('dump', nnId, 'capturedAt missing, no linked date; used import time'); }
        }
        const text = d.text as string;
        const fromAgent = d.origin === 'said-to-agent';
        if (d.origin !== undefined && d.origin !== 'note' && !fromAgent) mismatches.push(`dump ${nnId}: unknown origin ${JSON.stringify(d.origin)}`);
        insert(ctx, 'dumps', { id, text, captured_at: at, captured_from: 'web', captured_via: fromAgent ? 'next-notes:said-to-agent' : null, is_ask: text.includes('?') ? 1 : 0, status: 'done', idempotency_key: `next-notes:dump:${nnId}`, created_at: at, updated_at: at, created_by: ACTOR, updated_by: ACTOR });
        event('dump', id, { id, originRef: d.originRef ?? null }, id);
        counts.dump.imported++;
        (sample.dump ??= []).length < (options.sample ?? 3) && sample.dump.push({ nnId, id, capturedAt: at, origin: d.origin, text: text.slice(0, 200) });
        let position = 0;
        for (const plan of dumpPlans.get(nnId) ?? []) {
          if (!exists('media', plan.mediaId)) {
            insert(ctx, 'media', { id: plan.mediaId, path: plan.relPath, mime: plan.mime, bytes: plan.bytes, sha256: plan.sha256, created_at: at, updated_at: at });
            counts.media.imported++; idMap.media[plan.sourcePath] = plan.mediaId;
          } else counts.media.alreadyThere++;
          insert(ctx, 'dump_attachments', { id: `nn-att-${nnId}-${position}`, dump_id: id, kind: plan.kind, media_id: plan.mediaId, title: basename(plan.sourcePath), position, created_at: at, updated_at: at }, true);
          position++;
        }
      }
      // Themes: by name, reusing a live existing one.
      const themeByName = new Map<string, string>();
      const themeFor = (name: string): string => {
        const key = name.trim().toLowerCase();
        const hit = themeByName.get(key); if (hit) return hit;
        const existing = db.prepare('SELECT id FROM themes WHERE lower(name)=? AND discarded_at IS NULL AND merged_into_id IS NULL ORDER BY created_at LIMIT 1').get(key) as Row | undefined;
        let id: string;
        if (existing) id = existing.id;
        else {
          id = `nn-theme-${createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
          insert(ctx, 'themes', { id, name: name.trim(), status: 'mine', seen_at: importedAt });
          event('theme', id, { id, name: name.trim() });
          counts.theme.imported++; derived('theme', name, 'themes carry no date in the export; used import time');
          (sample.theme ??= []).length < (options.sample ?? 3) && sample.theme.push({ id, name: name.trim() });
        }
        themeByName.set(key, id); idMap.theme[name] = id; return id;
      };
      const seenThemes = new Set<string>();
      for (const t of themes) {
        const name = str(t.name); if (!name) { skip('theme', '(no name)', 'missing name'); continue; }
        if (seenThemes.has(name.toLowerCase())) { skip('theme', name, 'duplicate name in export'); continue; }
        seenThemes.add(name.toLowerCase());
        const before = counts.theme.imported; themeFor(name); if (counts.theme.imported === before) counts.theme.alreadyThere++;
      }
      // Signals
      for (const s of keptSignals) {
        const nnId = String(s.id), id = `nn-${nnId}`;
        idMap.signal[nnId] = id;
        if (exists('signals', id)) { counts.signal.alreadyThere++; continue; }
        let at = isoDate(s.createdAt);
        if (!at) {
          at = signalDumpDate(s);
          if (at) derived('signal', nnId, 'createdAt missing; used the earliest origin dump capturedAt'); else { at = importedAt; derived('signal', nnId, 'createdAt missing, no linked date; used import time'); }
        }
        insert(ctx, 'signals', { id, gist: s.gist, note: typeof s.note === 'string' ? s.note : '', seen_at: importedAt, created_at: at, updated_at: at, created_by: ACTOR, updated_by: ACTOR });
        event('signal', id, { id });
        counts.signal.imported++;
        (sample.signal ??= []).length < (options.sample ?? 3) && sample.signal.push({ nnId, id, createdAt: at, gist: s.gist, sources: arr(s.sources).length, dumpIds: arr(s.dumpIds) });
        for (const [position, source] of arr(s.sources).filter(isRecord).entries()) {
          let normalised: string | null = null, url = str(source.url);
          if (url) { try { normalised = normaliseUrl(url); } catch { drop('signal', nnId, `source url could not be normalised and was stored as given: ${url}`); } }
          insert(ctx, 'signal_sources', { id: `nn-src-${nnId}-${position}`, signal_id: id, url: url ?? null, url_normalised: normalised, author: str(source.author) ?? null, published_at: str(source.publishedAt) ?? null, title: str(source.title) ?? null, own_observation: source.ownObservation === true ? 1 : 0, position, created_at: at, updated_at: at, created_by: ACTOR, updated_by: ACTOR });
        }
        for (const dumpId of arr(s.dumpIds)) {
          if (!keptDumpIds.has(dumpId)) { drop('signal', nnId, `origin dump not imported: ${dumpId}`); continue; }
          insert(ctx, 'signal_origins', { signal_id: id, dump_id: `nn-${dumpId}`, created_at: at, updated_at: at, created_by: ACTOR, updated_by: ACTOR }, true);
        }
        for (const name of arr(s.themes)) if (str(name)) insert(ctx, 'signal_themes', { signal_id: id, theme_id: themeFor(name), created_at: at, created_by: ACTOR, updated_by: ACTOR }, true);
      }
      // Theories
      for (const t of theories) {
        const nnId = str(t.id);
        if (!nnId) { skip('theory', '(no id)', 'missing id'); continue; }
        if (excluded(nnId)) { skip('theory', nnId, 'flagged private and --exclude-private set'); continue; }
        if (!str(t.claim)) { skip('theory', nnId, 'missing claim'); continue; }
        if (!['mine', 'rephrased', 'agent'].includes(t.authorship)) { skip('theory', nnId, `authorship missing or invalid (${JSON.stringify(t.authorship)})`); continue; }
        const id = `nn-${nnId}`; keptTheories.add(nnId); idMap.theory[nnId] = id;
        if (exists('theories', id)) { counts.theory.alreadyThere++; continue; }
        let at = isoDate(t.createdAt);
        if (!at) {
          at = earliest(evidence.filter(e => e.theoryId === nnId).map(e => isoDate(signals.find(s => s.id === e.signalId)?.createdAt)));
          if (at) derived('theory', nnId, 'createdAt missing; used the earliest linked signal createdAt'); else { at = importedAt; derived('theory', nnId, 'createdAt missing, no linked date; used import time'); }
        }
        const hypothesis = hypotheses.has(nnId);
        const status = options.status === 'exported' || hypothesis ? t.status : 'held';
        if (!['held', 'draft', 'retired'].includes(status)) { skip('theory', nnId, `status invalid (${JSON.stringify(t.status)})`); keptTheories.delete(nnId); continue; }
        if (!hypothesis && options.status !== 'exported' && t.status !== 'held') drop('theory', nnId, `exported status ${JSON.stringify(t.status ?? null)} imported as held`);
        let horizon: number | null = null;
        if (t.horizon !== undefined && t.horizon !== null) {
          if (Number.isInteger(t.horizon) && t.horizon >= 1900 && t.horizon <= 2500) horizon = t.horizon; else drop('theory', nnId, `horizon ${JSON.stringify(t.horizon)} outside 1900-2500; left empty`);
        }
        const tripwire = typeof t.tripwire === 'string' ? t.tripwire : '';
        insert(ctx, 'theories', { id, claim: t.claim, body: typeof t.body === 'string' ? t.body : '', status, retire_reason: status === 'retired' ? t.retireReason ?? null : null, authorship: t.authorship, horizon, tripwire, tripwire_version: tripwire ? 1 : 0, seen_at: importedAt, created_at: at, updated_at: at, created_by: ACTOR, updated_by: ACTOR });
        insert(ctx, 'theory_versions', { theory_id: id, claim: t.claim, body: typeof t.body === 'string' ? t.body : '', tripwire, horizon, at, actor: ACTOR, created_at: at, updated_at: at, id: `nn-ver-${nnId}` });
        event('theory', id, { id });
        counts.theory.imported++;
        (sample.theory ??= []).length < (options.sample ?? 3) && sample.theory.push({ nnId, id, createdAt: at, status, authorship: t.authorship, claim: t.claim, horizon, confidence: arr(t.confidence).length, tripwire: tripwire.slice(0, 120) });
        for (const name of arr(t.themes)) if (str(name)) insert(ctx, 'theory_themes', { theory_id: id, theme_id: themeFor(name), created_by: ACTOR, created_at: at, updated_by: ACTOR }, true);
        counts.stance.inExport += arr(t.confidence).length;
        for (const c of arr(t.confidence).filter(isRecord)) {
          const when = isoDate(c.at);
          if (!Number.isInteger(c.level) || c.level < 1 || c.level > 5) { counts.stance.skipped++; skipped.push({ type: 'stance', id: nnId, reason: `confidence level invalid: ${JSON.stringify(c.level)}` }); continue; }
          if (!when) { counts.stance.skipped++; skipped.push({ type: 'stance', id: nnId, reason: 'confidence entry has no valid date; not invented' }); continue; }
          insert(ctx, 'stances', { id: ulid(), person_id: 'maggie', theory_id: id, confidence: c.level, note: typeof c.note === 'string' ? c.note : '', cause: 'set', at: when, created_at: when, updated_at: when });
          counts.stance.imported++;
        }
        if (!arr(t.confidence).length && status === 'held') consequences.push(`theory ${nnId} is held but has no confidence history (none invented)`);
      }
      // Theory relations
      const pairs = (kind: 'follows' | 'rivals') => {
        for (const t of theories) {
          const nnId = String(t.id); if (!keptTheories.has(nnId)) continue;
          for (const other of arr(t[kind])) {
            if (kind === 'follows' && notFollows.has(nnId)) { drop('theory', nnId, `follows link to ${other} dropped: the export says it only records which note the theory sits in`); continue; }
            if (!keptTheories.has(other) && !exists('theories', `nn-${other}`)) { drop('theory', nnId, `${kind} link to ${other} dropped: not imported`); continue; }
            if (other === nnId) { drop('theory', nnId, `${kind} link to itself dropped`); continue; }
            const a = `nn-${nnId}`, b = `nn-${other}`;
            if (kind === 'rivals') { const [x, y] = [a, b].sort(); insert(ctx, 'rivals', { a_id: x, b_id: y, created_by: ACTOR, updated_by: ACTOR }, true); continue; }
            const cycle = db.prepare('WITH RECURSIVE chain(id) AS (SELECT from_id FROM follows WHERE theory_id=? UNION SELECT f.from_id FROM follows f JOIN chain c ON f.theory_id=c.id) SELECT 1 FROM chain WHERE id=? LIMIT 1').get(b, a);
            if (cycle) { drop('theory', nnId, `follows link to ${other} dropped: would form a cycle`); continue; }
            insert(ctx, 'follows', { theory_id: a, from_id: b, created_by: ACTOR, updated_by: ACTOR }, true);
          }
        }
      };
      pairs('follows'); pairs('rivals');
      // Evidence follows the selection
      for (const e of evidence) {
        const label = `${e.signalId}→${e.theoryId}`;
        const signalOk = keptSignals.some(s => s.id === e.signalId) || exists('signals', `nn-${e.signalId}`);
        const theoryOk = keptTheories.has(String(e.theoryId)) || exists('theories', `nn-${e.theoryId}`);
        if (!signalOk || !theoryOk) { skip('evidence', label, !theoryOk ? 'theory not imported' : 'signal not imported'); continue; }
        if (e.stance !== 'supports' && e.stance !== 'undermines') { skip('evidence', label, `stance missing or invalid (${JSON.stringify(e.stance)}); not guessed`); continue; }
        const signal = signals.find(s => s.id === e.signalId);
        const at = isoDate(signal?.createdAt) ?? importedAt;
        const result = db.prepare('INSERT OR IGNORE INTO evidence (id,signal_id,theory_id,stance,note,owner_id,created_at,created_by,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(`nn-ev-${e.signalId}-${e.theoryId}`, `nn-${e.signalId}`, `nn-${e.theoryId}`, e.stance, typeof e.note === 'string' ? e.note : '', 'maggie', at, ACTOR, at, ACTOR);
        if (result.changes) { counts.evidence.imported++; (sample.evidence ??= []).length < (options.sample ?? 3) && sample.evidence.push({ signalId: e.signalId, theoryId: e.theoryId, stance: e.stance, note: e.note ?? '' }); } else counts.evidence.alreadyThere++;
      }
      const jobsAfter = (db.prepare('SELECT COUNT(*) n FROM jobs').get() as Row).n;
      const runsAfter = (db.prepare('SELECT COUNT(*) n FROM agent_runs').get() as Row).n;
      if (jobsAfter !== jobsBefore || runsAfter !== runsBefore) throw new Error('Import queued jobs or runs; aborting');
      // Predict what a public snapshot would publish for flagged items.
      const heldTheories = new Set([...keptTheories].filter(id => rows('theories', `nn-${id}`)?.status === 'held'));
      const publicSignals = new Set(evidence.filter(e => heldTheories.has(String(e.theoryId)) && (keptSignals.some(s => s.id === e.signalId))).map(e => String(e.signalId)));
      for (const f of flags) {
        const type = typeOf(f.id);
        const imported = type === 'dump' ? keptDumpIds.has(f.id) && !excluded(f.id) : type === 'signal' ? keptSignals.some(s => s.id === f.id) : type === 'theory' ? keptTheories.has(f.id) : type === 'theme' ? seenThemes.has(f.id.toLowerCase()) : false;
        const publicIf = imported && (type === 'theory' ? heldTheories.has(f.id) : type === 'signal' ? publicSignals.has(f.id) : type === 'theme');
        privacyReport.push({ id: f.id, type, reason: f.reason, imported, publicIfImported: publicIf });
      }
      if (options.dryRun) throw rollback;
    });
    try { run(); } catch (error) {
      if (error !== rollback) { for (const file of copied) try { unlinkSync(file); } catch { /* already gone */ } throw error; }
    }
    if (!options.dryRun && [...theories].some(t => str(t.tripwire) && keptTheories.has(String(t.id)))) {
      consequences.push('Held theories with tripwires were imported without the tripwire lookback job, so their tripwires are not checked against existing signals until a tripwire is edited. No paid jobs were queued.');
    }
    consequences.push('Imported items carry seen_at = import time, so they are not "new" in the Briefing; embeddings are empty, so signal similarity falls back to text relevance.');
    const dir = resolve(options.logDir ?? resolve(target, 'import-logs'));
    mkdirSync(dir, { recursive: true });
    logFile = resolve(dir, `import-${importedAt.replace(/[:.]/g, '-')}${options.dryRun ? '-dryrun' : ''}.json`);
    const provenanceFile = options.provenancePath ?? resolve(exportPath, '..', 'provenance.json');
    const provenance = existsSync(provenanceFile) ? JSON.parse(readFileSync(provenanceFile, 'utf8')) : {};
    const originRefs = Object.fromEntries(dumps.filter(d => d.id).map(d => [String(d.id), { originRef: d.originRef ?? null, origin: d.origin ?? null, provenance: provenance[String(d.id)] ?? null }]));
    const report: Report = { dryRun: !!options.dryRun, target, importedAt, counts, skipped, derivedDates, dropped, unholdable, mismatches, privacy: privacyReport, sample, logFile, idMap, consequences };
    writeFileSync(logFile, JSON.stringify({ ...report, originRefs }, null, 2), { mode: 0o600 });
    return report;
  } finally { db.close(); }
}

function parseArgs(argv: string[]): ImportOptions {
  const o: Partial<ImportOptions> = {};
  const list = (v: string) => v.split(',').map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--export') o.exportPath = next(); else if (a === '--data-dir') o.dataDir = next(); else if (a === '--log-dir') o.logDir = next();
    else if (a === '--privacy') o.privacyPath = next(); else if (a === '--hypothesis-ids') o.hypothesisIds = list(next()); else if (a === '--provenance') o.provenancePath = next(); else if (a === '--theory-ids') o.theoryIds = list(next()); else if (a === '--standing') o.standing = list(next());
    else if (a === '--exclude-private') o.excludePrivate = true; else if (a === '--status') o.status = next() as any; else if (a === '--videos') o.videos = next() as any;
    else if (a === '--dry-run') o.dryRun = true; else if (a === '--allow-real-data-dir') o.allowRealDataDir = true; else if (a === '--sample') o.sample = Number(next());
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.exportPath || !o.dataDir) throw new Error('Usage: import-next-notes --export <file> --data-dir <dir> [--dry-run] [--theory-ids a,b] [--standing x,y] [--exclude-private] [--status held|exported] [--videos file|skip] [--log-dir d] [--allow-real-data-dir]');
  return o as ImportOptions;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await importNextNotes(parseArgs(process.argv.slice(2)));
  const { idMap, sample, ...summary } = report; void idMap;
  console.log(JSON.stringify({ ...summary, sample }, null, 2));
}
