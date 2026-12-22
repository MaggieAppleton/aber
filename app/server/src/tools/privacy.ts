import { z } from 'zod';
import type { Database } from '../db/index.js';
import { define, enqueue, insert, parse, result, target, type Row, type ToolContext } from './core.js';
import { getDump } from './queries.js';
import { waitingImages } from './image-privacy.js';

/*
 Private originals. New text is checked before anything reads it; what every reader sees (processing, agents,
 chat, search, MCP, the public export, events) is the cleaned copy in the object's own column. The original of
 anything that was changed lives in private_originals and is shown only to the signed-in owner, by the app's own
 routes. Nothing here is reachable from MCP, agent tools or the export.

 Keeping the original of text that already exists (the redaction cleanup) uses the same two calls:
   keepOriginal(db, { ownerId, kind: 'dump', id, text: currentText })   // once, before overwriting
   ...write the cleaned text and set privacy_state='cleaned' (or call cleanExistingText)...
   restoreOriginal(db, { ownerId, kind: 'dump', id })                   // returns the original, then undo with writeBack
 kind is 'dump' or 'transcript' (id: "<dumpId>:<mediaId>"); any other kind (signal, theory) may use keepOriginal
 with its own field name, since the table is keyed by owner, kind, id and field.
*/
export type PrivacyKind = 'dump' | 'transcript';
export type PrivacyFindingRow = { category: string; quote: string; replacement: string };
type Where = { ownerId: string; kind: string; id: string; field?: string };
const field = (where: Where) => where.field ?? 'text';
const PART_TABLE: Record<PrivacyKind, { table: string; key: string }> = {
  dump: { table: 'dumps', key: 'id' },
  transcript: { table: 'transcripts', key: "dump_id||':'||media_id" },
};

/** Stores the original once. A second call never replaces the first original. */
export function keepOriginal(db: Database, input: Where & { text: string; findings?: PrivacyFindingRow[]; actor?: string; at?: string }): boolean {
  const at = input.at ?? new Date().toISOString();
  return db.prepare('INSERT OR IGNORE INTO private_originals (owner_id,object_kind,object_id,field,text,findings_json,created_at,created_by) VALUES (?,?,?,?,?,?,?,?)')
    .run(input.ownerId, input.kind, input.id, field(input), input.text, input.findings ? JSON.stringify(input.findings) : null, at, input.actor ?? 'system:privacy').changes > 0;
}
export function readOriginal(db: Database, where: Where): string | null {
  const found = db.prepare('SELECT text FROM private_originals WHERE owner_id=? AND object_kind=? AND object_id=? AND field=?').get(where.ownerId, where.kind, where.id, field(where)) as { text: string } | undefined;
  return found?.text ?? null;
}
export const restoreOriginal = readOriginal;
export function dropOriginal(db: Database, where: Where): void {
  db.prepare('DELETE FROM private_originals WHERE owner_id=? AND object_kind=? AND object_id=? AND field=?').run(where.ownerId, where.kind, where.id, field(where));
}
function setFindings(db: Database, where: Where, findings: PrivacyFindingRow[]): void {
  db.prepare('UPDATE private_originals SET findings_json=? WHERE owner_id=? AND object_kind=? AND object_id=? AND field=?').run(JSON.stringify(findings), where.ownerId, where.kind, where.id, field(where));
}
function dropHold(db: Database, where: Where): void {
  db.prepare('DELETE FROM privacy_holds WHERE owner_id=? AND object_kind=? AND object_id=? AND field=?').run(where.ownerId, where.kind, where.id, field(where));
}

type Part = { ownerId: string; kind: PrivacyKind; id: string; dumpId: string };
export function partOf(kind: PrivacyKind, id: string, ownerId: string): Part {
  return { ownerId, kind, id, dumpId: kind === 'dump' ? id : id.split(':')[0]! };
}
const rowOf = (db: Database, part: Part): Row => {
  const { table, key } = PART_TABLE[part.kind];
  const found = db.prepare(`SELECT * FROM ${table} WHERE ${key}=? AND owner_id=?`).get(part.id, part.ownerId) as Row | undefined;
  if (!found) throw new Error(`${part.kind} not found: ${part.id}`);
  return found;
};
function writePart(db: Database, part: Part, patch: { text?: string; state: string }, actor: string, at: string, tool: string): void {
  const before = rowOf(db, part);
  const { table, key } = PART_TABLE[part.kind];
  db.prepare(`UPDATE ${table} SET ${patch.text === undefined ? '' : 'text=@text,'}privacy_state=@state,updated_at=@at,updated_by=@actor WHERE ${key}=@id AND owner_id=@owner`)
    .run({ text: patch.text, state: patch.state, at, actor, id: part.id, owner: part.ownerId });
  const after = rowOf(db, part);
  const ctx: ToolContext = { db, actor: { kind: 'person', id: 'maggie' }, ownerId: part.ownerId, now: at, tool };
  insert(ctx, 'events', { at, actor, tool, object_kind: 'dump', object_id: part.dumpId, before_json: JSON.stringify(before), after_json: JSON.stringify(after), dump_id: part.dumpId });
}

/** Text the cleanup job found already stored: keeps the original, then writes the cleaned copy. */
export function cleanExistingText(db: Database, input: Part & { cleaned: string; findings?: PrivacyFindingRow[]; actor?: string }): void {
  const at = new Date().toISOString();
  db.transaction(() => {
    keepOriginal(db, { ...input, text: rowOf(db, input).text, findings: input.findings, actor: input.actor, at });
    writePart(db, input, { text: input.cleaned, state: 'cleaned' }, input.actor ?? 'system:privacy', at, 'cleanExistingText');
  })();
}

export type Verdict =
  | { verdict: 'clean' }
  | { verdict: 'cleaned'; cleaned: string; findings: PrivacyFindingRow[] }
  | { verdict: 'unsure'; reason: 'unsure' | 'check_failed'; proposed: string | null; findings: PrivacyFindingRow[] };

/** Records what the check decided about a part that is waiting on it. Raw text only ever moves out of private_originals here. */
export function applyVerdict(db: Database, part: Part, outcome: Verdict, actor = 'system:privacy'): void {
  const at = new Date().toISOString();
  db.transaction(() => {
    const original = readOriginal(db, part);
    if (original === null) throw new Error('The original text is missing');
    if (outcome.verdict === 'clean') {
      writePart(db, part, { text: original, state: 'clean' }, actor, at, 'checkPrivacy');
      dropOriginal(db, part); dropHold(db, part);
    } else if (outcome.verdict === 'cleaned') {
      writePart(db, part, { text: outcome.cleaned, state: 'cleaned' }, actor, at, 'checkPrivacy');
      setFindings(db, part, outcome.findings); dropHold(db, part);
    } else {
      writePart(db, part, { state: 'held' }, actor, at, 'checkPrivacy');
      db.prepare('INSERT OR REPLACE INTO privacy_holds (owner_id,object_kind,object_id,field,reason,proposed_text,findings_json,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(part.ownerId, part.kind, part.id, 'text', outcome.reason, outcome.proposed, JSON.stringify(outcome.findings), at);
    }
  })();
}

/** Parts of a dump whose text is not safe to read yet. */
export function waitingParts(db: Database, dumpId: string, states: string[]): Part[] {
  const marks = states.map(() => '?').join(',');
  const dump = db.prepare(`SELECT owner_id,id FROM dumps WHERE id=? AND privacy_state IN (${marks})`).get(dumpId, ...states) as Row | undefined;
  const transcripts = db.prepare(`SELECT owner_id,dump_id,media_id FROM transcripts WHERE dump_id=? AND privacy_state IN (${marks}) ORDER BY media_id`).all(dumpId, ...states) as Row[];
  return [...(dump ? [partOf('dump', dump.id, dump.owner_id)] : []), ...transcripts.map(t => partOf('transcript', `${t.dump_id}:${t.media_id}`, t.owner_id))];
}
export const isHeld = (db: Database, dumpId: string): boolean => waitingParts(db, dumpId, ['held']).length > 0 || waitingImages(db, dumpId, ['held']).length > 0;

/** What the owner sees in the Briefing: each held part with its original and the proposal. */
export function listPrivacyReviews(db: Database, ownerId = 'maggie'): Row[] {
  return (db.prepare(`SELECT h.*,d.captured_at FROM privacy_holds h JOIN dumps d ON d.id=CASE h.object_kind WHEN 'dump' THEN h.object_id ELSE substr(h.object_id,1,instr(h.object_id,':')-1) END
    WHERE h.owner_id=? AND d.deleted_at IS NULL ORDER BY d.captured_at,h.object_id`).all(ownerId) as Row[]).map(hold => ({
    id: `${hold.object_kind}:${hold.object_id}`, kind: hold.object_kind, objectId: hold.object_id, dumpId: partOf(hold.object_kind, hold.object_id, ownerId).dumpId,
    reason: hold.reason, original: readOriginal(db, { ownerId, kind: hold.object_kind, id: hold.object_id }) ?? '', proposed: hold.proposed_text,
    findings: parse(hold.findings_json, []), capturedAt: hold.captured_at,
  }));
}

/** Owner-only extras for dumps: the original text where one is kept. Used by the app's own routes, never by MCP or agents. */
export function withOriginals(db: Database, dumps: Row[], ownerId = 'maggie'): Row[] {
  return dumps.map(dump => {
    if (dump.privacyState === 'clean' || dump.privacyState === 'unchecked' || dump.privacyState === 'approved') return dump;
    const original = readOriginal(db, { ownerId, kind: 'dump', id: dump.id });
    const transcripts = (dump.transcripts ?? []).map((t: Row) => {
      const kept = readOriginal(db, { ownerId, kind: 'transcript', id: `${dump.id}:${t.media_id}` });
      return kept === null ? t : { ...t, originalText: kept };
    });
    return { ...dump, transcripts, ...(original === null ? {} : { originalText: original, first: dump.text ? dump.first : original.split('\n')[0] }) };
  });
}

export function enqueueNext(ctx: ToolContext, dumpId: string): void {
  const audio = (ctx.db.prepare("SELECT a.media_id FROM dump_attachments a WHERE a.dump_id=? AND a.kind='audio'").all(dumpId) as Row[])
    .some(a => !ctx.db.prepare('SELECT 1 FROM transcripts WHERE dump_id=? AND media_id=?').get(dumpId, a.media_id));
  const kind = audio ? 'transcribe' : 'process_dump';
  enqueue(ctx, kind, { dumpId }, `${kind}:${dumpId}:after-review:${ctx.now}`);
  ctx.db.prepare("UPDATE dumps SET status=?,error=NULL WHERE id=?").run(audio ? 'transcribing' : 'processing', dumpId);
}

export const privacyTools = {
  resolvePrivacy: define(z.object({
    kind: z.enum(['dump', 'transcript']), id: z.string().min(1),
    decision: z.enum(['accept', 'edit', 'keep_original', 'recheck']), text: z.string().optional(),
  }), 'person', (ctx, input) => {
    const part = partOf(input.kind, input.id, ctx.ownerId);
    const dump = target(ctx, 'dump', part.dumpId);
    ctx.dumpId = part.dumpId;
    const state = rowOf(ctx.db, part).privacy_state;
    if (state !== 'held') throw new Error('This text is not waiting for review');
    const hold = ctx.db.prepare('SELECT * FROM privacy_holds WHERE owner_id=? AND object_kind=? AND object_id=? AND field=?').get(ctx.ownerId, part.kind, part.id, 'text') as Row | undefined;
    const original = readOriginal(ctx.db, part);
    if (original === null) throw new Error('The original text is missing');
    const actor = `person:${ctx.ownerId}`;
    if (input.decision === 'recheck') {
      dropHold(ctx.db, part);
      ctx.db.prepare(`UPDATE ${PART_TABLE[part.kind].table} SET privacy_state='pending' WHERE ${PART_TABLE[part.kind].key}=?`).run(part.id);
      enqueueNext(ctx, part.dumpId);
      return result(ctx, 'dump', getDump(ctx.db, part.dumpId, ctx.ownerId)!);
    }
    let text: string, next: string;
    if (input.decision === 'keep_original') { text = original; next = 'approved'; }
    else if (input.decision === 'edit') { if (!input.text?.trim()) throw new Error('Edited text is required'); text = input.text; next = 'cleaned'; }
    else { if (hold?.proposed_text == null) throw new Error('There is no proposed text to accept; edit it or keep the original'); text = hold.proposed_text; next = 'cleaned'; }
    writePart(ctx.db, part, { text, state: next }, actor, ctx.now, 'resolvePrivacy');
    dropHold(ctx.db, part);
    if (next === 'approved') dropOriginal(ctx.db, part);
    if (!waitingParts(ctx.db, part.dumpId, ['held', 'pending']).length && !waitingImages(ctx.db, part.dumpId, ['held', 'pending']).length && !dump.deleted_at) enqueueNext(ctx, part.dumpId);
    return result(ctx, 'dump', getDump(ctx.db, part.dumpId, ctx.ownerId)!);
  }),
};
