import type { Database } from '../db/index.js';
import { applyVerdict, waitingParts } from './privacy.js';
import { applyImageVerdict, waitingImages } from './image-privacy.js';

/** Tests only: passes every dump waiting on the privacy check as clean, without calling a model. */
export function passPrivacy(db: Database, dumpId?: string): void {
  const ids = dumpId ? [dumpId] : (db.prepare("SELECT id FROM dumps WHERE privacy_state='pending' UNION SELECT dump_id FROM transcripts WHERE privacy_state='pending' UNION SELECT a.dump_id FROM dump_attachments a JOIN media m ON m.id=a.media_id WHERE m.privacy_state='pending'").all() as { id: string }[]).map(row => row.id);
  for (const id of ids) for (const part of waitingParts(db, id, ['pending'])) applyVerdict(db, part, { verdict: 'clean' });
  for (const id of ids) for (const image of waitingImages(db, id, ['pending'])) applyImageVerdict(db, image, { verdict: 'safe', categories: [], reason: '' });
}
