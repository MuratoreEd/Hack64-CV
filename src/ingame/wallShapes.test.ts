import { describe, expect, it } from "vitest";
import { TOLERANCE, segmentQuads, wallGroups } from "./wallShapes";
import { columnSpan } from "../collision/queries";
import type { InvisibleWallSegment } from "../probe/invisibleWalls";

const run = (columns: InvisibleWallSegment["columns"], more: Partial<InvisibleWallSegment> = {}): InvisibleWallSegment => {
  const [a, b] = [columns[0], columns[columns.length - 1]];
  return {
    x0: a.x, z0: a.z, x1: b.x, z1: b.z, yBase: 0, yLow: 0, yHigh: 0, kind: "exposed-ceiling",
    blockerAddr: 0, sourceIndex: 0, samples: columns.length, columns, ...more,
  };
};
const line = (n: number, f: (i: number) => [number, number, number, number]) =>
  Array.from({ length: n }, (_, i) => {
    const [x, z, yLow, yHigh] = f(i);
    return { x, z, yLow, yHigh };
  });

/** How far a cell's middle is from the nearest upright sheet, sideways and in
 * height. */
function off(q: number[][], x: number, z: number, low: number, high: number): number {
  return Math.min(...q.map((c) => {
    const [dx, dz] = [c[3] - c[0], c[5] - c[2]];
    const t = Math.min(1, Math.max(0, ((x - c[0]) * dx + (z - c[2]) * dz) / (dx * dx + dz * dz)));
    return Math.max(
      Math.hypot(x - c[0] - dx * t, z - c[2] - dz * t),
      Math.abs(low - (c[1] + (c[4] - c[1]) * t)),
      Math.abs(high - (c[10] + (c[7] - c[10]) * t)),
    );
  }));
}

describe("segmentQuads", () => {
  it.each([1, 4])("stands in for a bent, slanted run with a few sheets (scale %i)", (scale) => {
    const cells = line(600, (i) => [i - 300, Math.floor(i < 250 ? i / 3 : 83 + (i - 250) * 0.8), Math.floor(i / 5), 200 + Math.abs(i - 400)]);
    const q = segmentQuads(run(cells), scale);
    expect(q.length).toBeLessThan(12);
    for (const c of cells) {
      const mid = (v: number): number => ((columnSpan(v, scale)[0] + columnSpan(v, scale)[1]) / 2) * scale;
      expect(off(q, mid(c.x), mid(c.z), c.yLow * scale, c.yHigh * scale)).toBeLessThan(TOLERANCE + 2.5);
    }
  });

  it("leaves gaps open and doesn't smear a jump in height", () => {
    const cells = line(100, (i) => [i < 50 ? i : i + 60, 0, i < 25 ? 0 : 500, 900]);
    const q = segmentQuads(run(cells), 1);
    expect(q).toHaveLength(3);
    expect(q.some((c) => c[0] < 80 && c[3] > 80)).toBe(false);
    expect(q.every((c) => c[1] === c[4])).toBe(true);
  });

  it("crosses a lone cell so it shows from every side", () => {
    const q = segmentQuads(run(line(1, () => [10, 20, 0, 100])), 1);
    expect(q).toHaveLength(2);
    const width = (k: number): number[] => q.map((c) => Math.abs(c[3 + k] - c[k]));
    expect([width(0), width(2)]).toEqual([[2 * TOLERANCE, 0], [0, 2 * TOLERANCE]]);
  });

  it("draws a leaky wall as its strip", () => {
    const strip = [0, 0, 0, 1, 0, 0, 1, 5, 0, 0, 0, 0, 1, 5, 0, 0, 5, 0];
    const s = run(line(3, (i) => [i, 9, 0, 5]), { kind: "leaky-wall", leakStrip: strip });
    expect(segmentQuads(s, 4)).toEqual([[0, 0, 0, 4, 0, 0, 4, 20, 0, 4, 20, 0], [0, 0, 0, 4, 20, 0, 0, 20, 0, 0, 20, 0]]);
    // The game can't draw it in the wall's own plane: there it stands off it.
    const lifted = segmentQuads({ ...s, leakLift: [0, 0, 3] }, 4);
    expect(lifted.flat().filter((_, i) => i % 3 === 2).every((z) => z === 12)).toBe(true);
  });
});

describe("wallGroups", () => {
  it("groups by colour, leaves out hidden kinds and stays in the game's range", () => {
    const tall = run(line(20, (i) => [i, 0, 0, 20000]));
    const g = wallGroups([tall, run(line(5, (i) => [i, 0, 0, 9]), { kind: "out-of-bounds" })], 4, (k) => (k === "exposed-ceiling" ? 0xabcdef : null));
    expect(g).toHaveLength(1);
    expect(g[0].color).toBe(0xabcdef);
    expect(Math.max(...g[0].quads)).toBe(32767);
    expect(g[0].quads.every(Number.isInteger)).toBe(true);
  });
});
