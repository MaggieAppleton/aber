import type { Stance } from "./histories";

/** Stances closer together than this are one decision with a correction, for drawing only. */
export const BURST_MS = 60_000;

/** The stances a sparkline draws: a burst of quick clicks collapses to its final value, and a burst that lands back on
 *  the level before it draws nothing. Stored stances and the hover log are untouched. */
export function sparkPoints(stances: Stance[]): Stance[] {
  const bursts: Stance[] = [];
  let prevAt = NaN;
  for (const s of stances) {
    const at = s.at ? Date.parse(s.at) : NaN;
    // Coarsened public dates tie, so a day's changes collapse too.
    if (bursts.length && at - prevAt <= BURST_MS) bursts[bursts.length - 1] = s; else bursts.push(s);
    prevAt = at;
  }
  return bursts.filter((s, i) => i === 0 || s.level !== bursts[i - 1].level);
}
