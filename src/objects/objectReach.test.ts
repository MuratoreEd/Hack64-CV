import { describe, expect, it } from "vitest";
import { ObjectReach, objectBlock } from "./objectReach";
import { OBJECT_SURFACE_BASE, OBJECT_SURFACE_INDEX_BASE } from "./objectCollision";
import type { InvisibleWallSegment } from "../probe/invisibleWalls";

/** A segment over the given columns, blocked by an object surface unless said. */
const seg = (
  cols: [number, number, number, number][],
  blocker = OBJECT_SURFACE_BASE,
  source = 5,
): InvisibleWallSegment => ({
  x0: 0, z0: 0, x1: 0, z1: 0, yBase: 0,
  yLow: Math.min(...cols.map((c) => c[2])),
  yHigh: Math.max(...cols.map((c) => c[3])),
  kind: "exposed-ceiling",
  blockerAddr: blocker,
  sourceIndex: source,
  samples: cols.length,
  columns: cols.map(([x, z, yLow, yHigh]) => ({ x, z, yLow, yHigh })),
});
const all = () => true;
const cells = (v: InvisibleWallSegment[]) =>
  v.flatMap((s) => s.columns.map((c) => `${c.x},${c.z}:${c.yLow}-${c.yHigh}`)).sort();

describe("moving objects' reach", () => {
  it("keeps every pose's cells, and shows only what isn't blocked now", () => {
    // A platform swinging east: three poses, one column each.
    const r = new ObjectReach();
    const poses = [0, 10, 20].map((x) => seg([[x, 0, 0, 100]]));
    for (const p of poses) r.add("A", [p]);
    // On screen now: the last pose.
    expect(cells(r.view(all, [poses[2]]))).toEqual(["0,0:0-100", "10,0:0-100"]);
    // Back at the first pose: the others are its reach.
    expect(cells(r.view(all, [poses[0]]))).toEqual(["10,0:0-100", "20,0:0-100"]);
  });

  it("counts a column blocked now over a different height as reach", () => {
    const r = new ObjectReach();
    r.add("A", [seg([[0, 0, 0, 100]])]);
    // Same column, now blocked only higher up: the lower band is elsewhere in the cycle.
    expect(cells(r.view(all, [seg([[0, 0, 50, 100]])]))).toEqual(["0,0:0-100"]);
    expect(r.view(all, [seg([[0, 0, -10, 200]])])).toEqual([]);
  });

  it("only counts blocks an object takes part in", () => {
    const r = new ObjectReach();
    const level = seg([[1, 1, 0, 100]], 0x80400000, 7); // the level's own wall
    const stepOff = seg([[2, 2, 0, 100]], 0x80400000, OBJECT_SURFACE_INDEX_BASE + 3); // off a platform edge
    expect(objectBlock(level)).toBe(false);
    expect(objectBlock(stepOff)).toBe(true);
    r.add("A", [level, stepOff]);
    expect(cells(r.view(all, []))).toEqual(["2,2:0-100"]);
  });

  it("leaves out groups whose objects are gone, and dedupes overlapping groups", () => {
    const r = new ObjectReach();
    r.add("A", [seg([[0, 0, 0, 100]])]);
    r.add("A,B", [seg([[0, 0, 0, 100]]), seg([[5, 5, 0, 100]])]);
    expect(cells(r.view(all, []))).toEqual(["0,0:0-100", "5,5:0-100"]);
    expect(cells(r.view((o) => o === "A", []))).toEqual(["0,0:0-100"]);
  });

  it("hands back the same segment while it doesn't change (a pick survives redraws)", () => {
    const r = new ObjectReach();
    r.add("A", [seg([[0, 0, 0, 100], [1, 0, 0, 100]])]);
    const first = r.view(all, []);
    expect(r.view(all, [])[0]).toBe(first[0]);
    expect(r.view(all, [seg([[0, 0, 0, 100]])])[0]).not.toBe(first[0]);
  });
});
