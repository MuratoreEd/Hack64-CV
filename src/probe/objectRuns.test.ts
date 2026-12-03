import { describe, expect, it } from "vitest";
import { makeSurface } from "../collision/geometry";
import { findInvisibleWalls, probeReach, spliceRegions, surfacesNear, type InvisibleWallSegment } from "./invisibleWalls";
import { arrangeObjects, cutSegments, runColumns } from "./objectRuns";
import type { Surface } from "../collision/surface";

type V = [number, number, number];
const DYN = 1;

// A 2000×2000 ground with a leaked ceiling on the west (level geometry).
function level(): Surface[] {
  let a = 0x1000;
  const s = (v1: V, v2: V, v3: V) => makeSurface(v1, v2, v3, { address: (a += 0x30), index: a })!;
  return [
    s([-1000, 0, -1000], [-1000, 0, 1000], [1000, 0, 1000]),
    s([-1000, 0, -1000], [1000, 0, 1000], [1000, 0, -1000]),
    s([-800, 100, -200], [-590, 100, 200], [-800, 100, 200]),
    s([-800, 100, -200], [-590, 100, -200], [-590, 100, 200]),
  ];
}

// A wall-less plate (top 110, underside `under`) owned by `owner`.
function plate(owner: number, x: number, z: number, under = 100, w = 200): Surface[] {
  let a = 0xc0000000 + owner * 0x1000;
  const s = (v1: V, v2: V, v3: V) =>
    makeSurface(v1, v2, v3, { address: (a += 0x30) >>> 0, flags: DYN, index: 0x100000 + owner * 0x100 + (a & 0xff), object: owner })!;
  return [
    s([x, 110, z], [x, 110, z + w], [x + w, 110, z + w]),
    s([x, 110, z], [x + w, 110, z + w], [x + w, 110, z]),
    s([x, under, z], [x + w, under, z + w], [x, under, z + w]),
    s([x, under, z], [x + w, under, z], [x + w, under, z + w]),
  ];
}

const cells = (segs: readonly InvisibleWallSegment[]) =>
  segs.flatMap((g) => g.columns.map((c) => `${c.x},${c.z},${c.yLow},${c.yHigh}`)).sort();
const opts = { boundary: 8192, skyCap: 400 };

describe("probing around objects one set at a time", () => {
  it("labels columns with the objects that reach them", () => {
    const m = probeReach(50); // 166
    // Plates 1 and 2 close enough for their regions to overlap; 3 far off.
    const objs = [...plate(1, 0, 0), ...plate(2, 300, 0), ...plate(3, -900, 600)];
    const a = arrangeObjects(objs, m);
    expect(a.boxes).toHaveLength(3);
    expect(a.signatureAt(100, 100)).toBe("1");
    expect(a.signatureAt(250, 100)).toBe("1,2"); // between them, within both
    expect(a.signatureAt(450, 100)).toBe("2");
    expect(a.signatureAt(-800, 700)).toBe("3");
    expect(a.signatureAt(900, -900)).toBe("");
    expect(a.runs.map((r) => r.owners).sort()).toEqual(["1", "1,2", "2", "3"]);
    const pair = a.runs.find((r) => r.owners === "1,2")!;
    expect(pair.region).toEqual({ minX: 300 - m, maxX: 200 + m, minZ: -m, maxZ: 200 + m });
    expect(pair.surfaces).toHaveLength(8);
  });

  it("spliced together, the runs equal one run over everything", () => {
    const statics = level();
    // Overlapping plates at different heights, so the pair patch matters.
    const objs = [...plate(1, 0, -100), ...plate(2, 300, -100, 60), ...plate(3, 500, 400, 90, 150)];
    const whole = findInvisibleWalls([...statics, ...objs], { ...opts, objects: true, merge: false });
    const base = findInvisibleWalls(statics, { ...opts, merge: false });
    const m = probeReach(50);
    const a = arrangeObjects(objs, m);
    const patch = a.runs.flatMap((r) => {
      const res = findInvisibleWalls([...surfacesNear(statics, [r.region], m), ...r.surfaces], {
        ...opts, objects: true, merge: false, regions: [r.region],
      });
      return runColumns(a, r.owners, res.segments);
    });
    const spliced = spliceRegions(base.segments, a.boxes, patch);
    expect(cells(spliced)).toEqual(cells(whole.segments));
    // Not vacuous: the objects block somewhere, and a pair patch exists.
    expect(spliced.some((g) => g.blockerAddr >= 0xc0000000)).toBe(true);
    expect(a.runs.some((r) => r.owners.includes(","))).toBe(true);
  });

  it("cuts segments to the columns kept, the same object while unchanged", () => {
    const seg: InvisibleWallSegment = {
      x0: 0, z0: 0, x1: 2, z1: 0, yBase: 0, yLow: 0, yHigh: 100, kind: "exposed-ceiling",
      blockerAddr: 1, sourceIndex: 1, samples: 3,
      columns: [{ x: 0, z: 0, yLow: 0, yHigh: 50 }, { x: 1, z: 0, yLow: 0, yHigh: 100 }, { x: 2, z: 0, yLow: 0, yHigh: 80 }],
    };
    expect(cutSegments([seg], () => true)[0]).toBe(seg);
    expect(cutSegments([seg], () => false)).toEqual([]);
    const memo = new Map();
    const a = cutSegments([seg], (x) => x !== 1, undefined, memo)[0];
    expect(a.columns.map((c) => c.x)).toEqual([0, 2]);
    expect([a.yLow, a.yHigh]).toEqual([0, 80]);
    expect(cutSegments([seg], (x) => x !== 1, memo)[0]).toBe(a);
  });
});
