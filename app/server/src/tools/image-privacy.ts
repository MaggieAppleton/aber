import { z } from 'zod';
import type { Database } from '../db/index.js';
import { define, result, update, parse, type Row } from './core.js';
import { actorString } from './authority.js';
import { enqueueNext, waitingParts } from './privacy.js';

/*
 Image privacy. Images are private until a vision check says they are safe or the owner says so; nothing is edited.
 media.privacy_state: unchecked (older media), pending (new image, waiting), private (audio and files, risky images,
 or the owner's choice), held (unsure or the check failed, private until the owner decides), public.
 Only public images may be read by processing or leave the owner's login. The check's reason and categories can
 quote names or messages, so they live only in image_checks, read by the owner's own routes.
*/
export type ImageState = 'unchecked' | 'pending' | 'private' | 'held' | 'public';
export type ImageVerdict = { verdict: 'safe' | 'private' | 'unsure' | 'check_failed'; categories: string[]; reason: string };
export type WaitingImage = { ownerId: string; mediaId: string; path: string; mime: string; dumpId: string };

/** Where new media starts: images wait for the check, everything else (audio, video, files) stays private. */
export const initialMediaState = (mime: string): ImageState => (mime.startsWith('image/') ? 'pending' : 'private');

/** Images of a dump whose privacy state is one of `states`. */
export function waitingImages(db: Database, dumpId: string, states: ImageState[]): WaitingImage[] {
  const marks = states.map(() => '?').join(',');
  return (db.prepare(`SELECT DISTINCT m.owner_id,m.id,m.path,m.mime,a.dump_id,a.position FROM dump_attachments a JOIN media m ON m.id=a.media_id
    WHERE a.dump_id=? AND a.kind='image' AND m.privacy_state IN (${marks}) ORDER BY a.position,m.id`).all(dumpId, ...states) as Row[])
    .map(row => ({ ownerId: row.owner_id, mediaId: row.id, path: row.path, mime: row.mime, dumpId: row.dump_id }));
}

/** The image attachments a model may be shown: public ones only, so text read from a private image cannot reach a signal. */
export const modelImages = (attachments: Row[], limit = 4): Row[] =>
  attachments.filter(item => item.kind === 'image' && (item.privacyState ?? item.privacy_state) === 'public').slice(0, limit);

/** Ids of the images that may appear in anything public. */
export function publicImages(db: Database, ownerId: string): string[] {
  return (db.prepare("SELECT id FROM media WHERE owner_id=? AND privacy_state='public' ORDER BY id").all(ownerId) as Row[]).map(row => row.id);
}

/** Records what the check decided about a pending image. */
export function applyImageVerdict(db: Database, image: WaitingImage, outcome: ImageVerdict, model = 'gpt-6-luna', actor = 'system:privacy'): void {
  const at = new Date().toISOString();
  const state: ImageState = outcome.verdict === 'safe' ? 'public' : outcome.verdict === 'private' ? 'private' : 'held';
  db.transaction(() => {
    db.prepare('UPDATE media SET privacy_state=?,updated_at=?,updated_by=? WHERE id=? AND owner_id=?').run(state, at, actor, image.mediaId, image.ownerId);
    db.prepare('INSERT OR REPLACE INTO image_checks (owner_id,media_id,verdict,categories_json,reason,model,checked_at,decided_by) VALUES (?,?,?,?,?,?,?,NULL)')
      .run(image.ownerId, image.mediaId, outcome.verdict, JSON.stringify(outcome.categories), outcome.reason, model, at);
  })();
}

/** What the owner sees in the Briefing: each held image with what the check saw. */
export function listImageReviews(db: Database, ownerId = 'maggie'): Row[] {
  return (db.prepare(`SELECT m.id media_id,m.mime,c.verdict,c.categories_json,c.reason,a.dump_id,d.captured_at
    FROM media m JOIN image_checks c ON c.media_id=m.id AND c.owner_id=m.owner_id
    JOIN dump_attachments a ON a.media_id=m.id JOIN dumps d ON d.id=a.dump_id
    WHERE m.owner_id=? AND m.privacy_state='held' AND d.deleted_at IS NULL GROUP BY m.id ORDER BY d.captured_at,m.id`).all(ownerId) as Row[])
    .map(row => ({ id: `image:${row.media_id}`, mediaId: row.media_id, mime: row.mime, dumpId: row.dump_id, reason: row.verdict === 'check_failed' ? 'check_failed' : 'unsure',
      categories: parse<string[]>(row.categories_json, []), note: row.reason, capturedAt: row.captured_at }));
}

export const imagePrivacyTools = {
  resolveImagePrivacy: define(z.object({ mediaId: z.string().min(1), decision: z.enum(['private', 'public', 'recheck']) }), 'person', (ctx, input) => {
    const media = ctx.db.prepare('SELECT * FROM media WHERE id=? AND owner_id=?').get(input.mediaId, ctx.ownerId) as Row | undefined;
    if (!media) throw new Error(`media not found: ${input.mediaId}`);
    if (media.privacy_state !== 'held') throw new Error('This image is not waiting for review');
    const dumpId = (ctx.db.prepare("SELECT dump_id FROM dump_attachments WHERE media_id=? AND owner_id=? ORDER BY position LIMIT 1").get(input.mediaId, ctx.ownerId) as Row | undefined)?.dump_id as string | undefined;
    ctx.before = media; ctx.dumpId = dumpId;
    const state: ImageState = input.decision === 'recheck' ? 'pending' : input.decision;
    update(ctx, 'media', input.mediaId, { privacy_state: state });
    if (input.decision === 'recheck') ctx.db.prepare('DELETE FROM image_checks WHERE owner_id=? AND media_id=?').run(ctx.ownerId, input.mediaId);
    else ctx.db.prepare('UPDATE image_checks SET decided_by=? WHERE owner_id=? AND media_id=?').run(actorString(ctx.actor), ctx.ownerId, input.mediaId);
    const after = ctx.db.prepare('SELECT * FROM media WHERE id=?').get(input.mediaId) as Row;
    if (dumpId) {
      const dump = ctx.db.prepare('SELECT deleted_at FROM dumps WHERE id=?').get(dumpId) as Row;
      const waiting = waitingParts(ctx.db, dumpId, ['held', 'pending']).length + waitingImages(ctx.db, dumpId, ['held', 'pending']).length;
      if (!dump.deleted_at && (input.decision === 'recheck' || !waiting)) enqueueNext(ctx, dumpId);
    }
    return result(ctx, 'media', after);
  }),
};
