import { describe, expect, it } from "vitest";
import { sparkPoints } from "./spark-points";
import { xOf } from "./confidence-spark";
import type { Stance } from "./histories";

const st = (level: number, at: string): Stance => ({ id: at, date: "", short: "", level, note: "", at });
// "Local models absorb most everyday agent work" in the example data
const history = [
  st(2, "2026-11-01T16:02:52.577Z"), st(3, "2026-11-01T16:45:32.628Z"), st(2, "2026-11-01T16:45:33.386Z"), st(3, "2026-11-01T19:55:08.211Z"),
  st(5, "2026-11-04T18:22:40.280Z"), st(2, "2026-11-04T18:22:49.910Z"), st(1, "2026-11-04T18:22:51.124Z"),
];

describe("sparkPoints", () => {
  it("collapses quick corrections to their final value and keeps real changes", () => {
    expect(sparkPoints(history).map(s => s.level)).toEqual([2, 3, 1]);
  });
  it("draws every point at least 8px apart", () => {
    const p = sparkPoints(history), xs = p.map(s => xOf(s, p));
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(8);
  });
  it("collapses same-day changes when public dates are coarsened to midnight", () => {
    const d = "2026-11-01T00:00:00.000Z";
    expect(sparkPoints([st(2, "2026-10-30T00:00:00.000Z"), st(3, d), st(2, d), st(4, d)]).map(s => s.level)).toEqual([2, 4]);
  });
  it("keeps stances without a timestamp, such as Now", () => {
    expect(sparkPoints([st(2, "2026-11-01T00:00:00Z"), { ...st(4, ""), at: undefined }]).map(s => s.level)).toEqual([2, 4]);
  });
});
