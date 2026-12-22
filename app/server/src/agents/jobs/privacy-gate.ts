import { applyVerdict, readOriginal, waitingParts } from '../../tools/privacy.js';
import type { AgentDatabase, RunContext } from '../types.js';
import { assessText } from './privacy.js';

/**
 * Checks every part of a dump that is still waiting on the privacy check and records the result.
 * Returns 'held' while anything needs the owner or a retry, so the caller must not process the dump.
 */
export async function ensureClean(db: AgentDatabase, dumpId: string, ctx: RunContext = {}): Promise<'clear' | 'held'> {
  for (const part of waitingParts(db, dumpId, ['pending'])) {
    const original = readOriginal(db, part);
    if (original === null) throw new Error('The original text is missing');
    applyVerdict(db, part, await assessText(db, original, { ...ctx, jobId: undefined, dumpId }));
  }
  return waitingParts(db, dumpId, ['held', 'pending']).length ? 'held' : 'clear';
}

/** Defensive check for code that reads a dump: raw text is never available through the dump while this is true. */
export function assertReadable(db: AgentDatabase, dumpId: string): void {
  if (waitingParts(db, dumpId, ['held', 'pending']).length) throw new Error('This dump is waiting on the privacy check');
}
