import { applyVerdict, readOriginal, waitingParts } from '../../tools/privacy.js';
import { applyImageVerdict, waitingImages } from '../../tools/image-privacy.js';
import type { AgentDatabase, RunContext } from '../types.js';
import { assessImage } from './image-privacy.js';
import { assessText } from './privacy.js';

/**
 * Checks every part of a dump that is still waiting on the privacy check (text, transcripts, images) and records the result.
 * Returns 'held' while anything needs the owner or a retry, so the caller must not process the dump.
 */
export function ensureClean(db: AgentDatabase, dumpId: string, ctx: RunContext = {}): Promise<'clear' | 'held'> {
  // The processing job and a chat turn can ask for the same dump at once; the second must wait for the first,
  // not find the original already dropped.
  let running = inFlight.get(db);
  if (!running) inFlight.set(db, running = new Map());
  const existing = running.get(dumpId);
  if (existing) return existing;
  const promise = checkParts(db, dumpId, ctx).finally(() => running.delete(dumpId));
  running.set(dumpId, promise);
  return promise;
}

const inFlight = new WeakMap<AgentDatabase, Map<string, Promise<'clear' | 'held'>>>();

async function checkParts(db: AgentDatabase, dumpId: string, ctx: RunContext): Promise<'clear' | 'held'> {
  const own = { ...ctx, jobId: undefined, dumpId };
  for (const part of waitingParts(db, dumpId, ['pending'])) {
    const original = readOriginal(db, part);
    if (original === null) throw new Error('The original text is missing');
    applyVerdict(db, part, await assessText(db, original, own));
  }
  for (const image of waitingImages(db, dumpId, ['pending'])) applyImageVerdict(db, image, await assessImage(db, image, own));
  return waitingParts(db, dumpId, ['held', 'pending']).length || waitingImages(db, dumpId, ['held', 'pending']).length ? 'held' : 'clear';
}

/** Defensive check for code that reads a dump: raw text is never available through the dump while this is true. */
export function assertReadable(db: AgentDatabase, dumpId: string): void {
  if (waitingParts(db, dumpId, ['held', 'pending']).length || waitingImages(db, dumpId, ['held', 'pending']).length) throw new Error('This dump is waiting on the privacy check');
}
