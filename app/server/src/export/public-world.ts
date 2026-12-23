import type Database from 'better-sqlite3';

/* The public snapshot is an allowlist: every field below is named on purpose. Nothing is spread from a row, so a new
   column, table or object state stays private until it is added here. */
type Row = Record<string, any>;
const OWNER = 'maggie';
const EPOCH = '1970-01-01T00:00:00.000Z';

const day = (at: string | null) => at ? `${at.slice(0, 10)}T00:00:00.000Z` : EPOCH;
const label = (at: string, options: Intl.DateTimeFormatOptions) => new Date(at).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
const publicUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    const host = url.hostname;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.includes(':')) return null;
    return url.href;
  } catch { return null; }
};
const by = <T extends Row>(rows: T[], key: string) => {
  const map = new Map<string, T[]>();
  for (const row of rows) { const list = map.get(row[key]); if (list) list.push(row); else map.set(row[key], [row]); }
  return map;
};

export type PublicWorld = { themes: Row[]; theories: Row[]; signals: Row[]; prototypes: Row[]; dumps: []; suggestions: []; merges: []; stances: []; relationships: Row };

export function buildPublicWorld(db: Database.Database): PublicWorld {
  const all = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as Row[];
  const themeRows = all(`SELECT id,name FROM themes WHERE owner_id=? AND status='mine' AND discarded_at IS NULL AND merged_into_id IS NULL ORDER BY created_at,id`, OWNER);
  const theoryRows = all(`SELECT id,claim,body,horizon,tripwire FROM theories WHERE owner_id=? AND status='held' AND discarded_at IS NULL AND merged_into_id IS NULL ORDER BY created_at,id`, OWNER);
  const prototypeRows = all(`SELECT id,name,body,status,links_json FROM prototypes WHERE owner_id=? AND draft=0 AND discarded_at IS NULL ORDER BY created_at,id`, OWNER);
  const themeIds = new Set(themeRows.map(r => r.id));
  const theoryIds = new Set(theoryRows.map(r => r.id));
  const prototypeIds = new Set(prototypeRows.map(r => r.id));

  // A signal is published only as support for a published theory, through evidence you accepted.
  const evidenceRows = all(`SELECT e.signal_id,e.theory_id,e.stance FROM evidence e JOIN signals s ON s.id=e.signal_id
    WHERE e.owner_id=? AND s.discarded_at IS NULL AND s.merged_into_id IS NULL AND s.deleted_by_dump_id IS NULL ORDER BY e.signal_id,e.theory_id`, OWNER)
    .filter(e => theoryIds.has(e.theory_id));
  const signalIds = new Set(evidenceRows.map(e => e.signal_id));
  const signalRows = all(`SELECT id,gist,created_at FROM signals WHERE owner_id=? ORDER BY created_at,id`, OWNER).filter(s => signalIds.has(s.id));
  const sourceRows = all(`SELECT signal_id,url,title,author,published_at,own_observation FROM signal_sources WHERE owner_id=? ORDER BY signal_id,position,id`, OWNER);
  const signalThemes = all(`SELECT signal_id,theme_id FROM signal_themes WHERE owner_id=? ORDER BY signal_id,theme_id`, OWNER).filter(r => signalIds.has(r.signal_id) && themeIds.has(r.theme_id));
  const theoryThemes = all(`SELECT theory_id,theme_id FROM theory_themes WHERE owner_id=? ORDER BY theory_id,theme_id`, OWNER).filter(r => theoryIds.has(r.theory_id) && themeIds.has(r.theme_id));
  const follows = all(`SELECT theory_id,from_id FROM follows WHERE owner_id=?`, OWNER).filter(r => theoryIds.has(r.theory_id) && theoryIds.has(r.from_id));
  const rivals = all(`SELECT a_id,b_id FROM rivals WHERE owner_id=?`, OWNER).filter(r => theoryIds.has(r.a_id) && theoryIds.has(r.b_id));
  const protoTheories = all(`SELECT prototype_id,theory_id FROM prototype_theories WHERE owner_id=? ORDER BY prototype_id,theory_id`, OWNER).filter(r => prototypeIds.has(r.prototype_id) && theoryIds.has(r.theory_id));
  const stanceRows = all(`SELECT theory_id,confidence,at FROM stances WHERE owner_id=? ORDER BY at,rowid`, OWNER).filter(r => theoryIds.has(r.theory_id));

  const sourcesBy = by(sourceRows, 'signal_id'), themesBySignal = by(signalThemes, 'signal_id'), evidenceBySignal = by(evidenceRows, 'signal_id'), evidenceByTheory = by(evidenceRows, 'theory_id');
  const themesByTheory = by(theoryThemes, 'theory_id'), followsBy = by(follows, 'theory_id'), stancesBy = by(stanceRows, 'theory_id'), protoByTheory = by(protoTheories, 'theory_id'), protoBy = by(protoTheories, 'prototype_id');

  const signals = signalRows.map(s => {
    const sources = (sourcesBy.get(s.id) ?? []).map(x => ({ url: publicUrl(x.url), title: x.title ?? null, author: x.author ?? null, publishedAt: x.published_at ?? null, ownObservation: !!x.own_observation }));
    const first = sources[0];
    let source = 'My observation';
    if (first && !first.ownObservation) source = first.url ? new URL(first.url).hostname.replace(/^www\./, '') : first.author || 'My observation';
    return {
      id: s.id, gist: s.gist, note: '', sources, source, seenAt: EPOCH, createdAt: day(s.created_at), day: label(s.created_at, { weekday: 'short', day: 'numeric', month: 'short' }), dump: '', dumps: [], origins: [],
      themes: (themesBySignal.get(s.id) ?? []).map(t => t.theme_id),
      evidence: (evidenceBySignal.get(s.id) ?? []).map(e => ({ theory: e.theory_id, theoryId: e.theory_id, stance: e.stance, suggested: false, note: '' })),
    };
  });

  const theories = theoryRows.map(t => {
    const stances = (stancesBy.get(t.id) ?? []).map(s => ({ confidence: s.confidence, level: s.confidence, note: '', cause: '', date: label(s.at, { day: 'numeric', month: 'short', year: 'numeric' }), short: label(s.at, { month: 'short', year: '2-digit' }), at: day(s.at) }));
    const evidence = (evidenceByTheory.get(t.id) ?? []).map(e => ({ signalId: e.signal_id, signal_id: e.signal_id, theory: t.id, stance: e.stance, note: '' }));
    return {
      id: t.id, claim: t.claim, body: t.body, status: 'held', draft: false, horizon: t.horizon, tripwire: t.tripwire, tripwireVersion: 0, seenAt: EPOCH,
      authorship: '', confidence: stances.at(-1)?.confidence ?? null, history: stances.map(s => s.confidence), stances,
      themes: (themesByTheory.get(t.id) ?? []).map(r => r.theme_id),
      follows: (followsBy.get(t.id) ?? []).map(r => r.from_id),
      leadsTo: follows.filter(r => r.from_id === t.id).map(r => r.theory_id),
      rivals: rivals.filter(r => r.a_id === t.id || r.b_id === t.id).map(r => r.a_id === t.id ? r.b_id : r.a_id),
      evidence, supports: evidence.filter(e => e.stance === 'supports').length, undermines: evidence.filter(e => e.stance === 'undermines').length,
      prototypes: (protoByTheory.get(t.id) ?? []).map(r => r.prototype_id),
      pending: 0, challenge: false, suggestions: [], tripwireState: t.tripwire ? 'watching' : 'empty', tripwireHits: [], tripwireDecisions: {}, versions: [],
    };
  });

  const themes = themeRows.map(t => {
    const own = signals.filter(s => s.themes.includes(t.id));
    const held = theories.filter(x => x.themes.includes(t.id));
    return { id: t.id, name: t.name, status: 'mine', draft: false, seenAt: EPOCH, signals: own.length, signalIds: own.map(s => s.id), theories: held.map(x => x.id), fresh: 0, open: !held.length };
  });

  const prototypes = prototypeRows.map(p => {
    let links: { url: string; title?: string }[] = [];
    try {
      const parsed = JSON.parse(p.links_json);
      links = (Array.isArray(parsed) ? parsed : []).flatMap((l: any) => {
        const url = publicUrl(typeof l === 'string' ? l : l?.url);
        return url ? [{ url, ...(typeof l?.label === 'string' ? { title: l.label } : {}) }] : [];
      });
    } catch { /* unreadable links stay private */ }
    return { id: p.id, name: p.name, body: p.body, status: p.status, draft: false, seenAt: EPOCH, links, media: [], theories: (protoBy.get(p.id) ?? []).map(r => r.theory_id) };
  });

  return {
    themes, theories, signals, prototypes, dumps: [], suggestions: [], merges: [], stances: [],
    relationships: {
      signalThemes: signalThemes.map(r => ({ signal_id: r.signal_id, theme_id: r.theme_id })),
      theoryThemes: theoryThemes.map(r => ({ theory_id: r.theory_id, theme_id: r.theme_id })),
      evidence: evidenceRows.map(e => ({ signal_id: e.signal_id, theory_id: e.theory_id, stance: e.stance })),
      rivals: rivals.map(r => ({ a_id: r.a_id, b_id: r.b_id })), follows: follows.map(r => ({ theory_id: r.theory_id, from_id: r.from_id })),
      prototypeTheories: protoTheories.map(r => ({ prototype_id: r.prototype_id, theory_id: r.theory_id })),
    },
  };
}

/* Last line of defence before anything is published: the world must hold something, and none of the private text or ids
   that sit in the same database may appear in it. Throws, so the caller keeps the last good copy. */
const MIN_PRIVATE_TEXT = 12;
export function assertPublishable(db: Database.Database, world: PublicWorld): string {
  if (!world.themes.length && !world.theories.length) throw new Error('Nothing to publish: no themes or theories are marked for the public copy');
  const json = JSON.stringify(world);
  const rows = (sql: string) => db.prepare(sql).all() as Row[];
  const needles: [string, string][] = [];
  for (const r of rows('SELECT object_kind,object_id,text FROM private_originals')) needles.push([`private original of ${r.object_kind}`, r.text]);
  for (const r of rows('SELECT object_kind,proposed_text AS text FROM privacy_holds WHERE proposed_text IS NOT NULL')) needles.push([`held ${r.object_kind} text`, r.text]);
  for (const r of rows('SELECT id FROM dumps')) needles.push(['a dump id', r.id]);
  for (const r of rows('SELECT id,path FROM media')) { needles.push(['a media id', r.id]); needles.push(['a media path', r.path]); }
  for (const [what, text] of needles) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (value.length >= (what.endsWith('id') ? 8 : MIN_PRIVATE_TEXT) && json.includes(value)) throw new Error(`Refusing to publish: ${what} appears in the public copy`);
  }
  return json;
}
