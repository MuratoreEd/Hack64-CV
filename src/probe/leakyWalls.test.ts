import { describe, expect, it } from "vitest";
import { makeSurface } from "../collision/geometry";
import { SpatialPartition } from "../collision/partition";
import type { Surface } from "../collision/surface";
import { findInvisibleWalls } from "./invisibleWalls";
import { findWallLeak } from "./leakyWalls";

type P = [number, number];

let nextAddr = 0x1000;

/** A vertical quad from p to q, y0..y1, its normal facing away from `inside`. */
function face(p: P, q: P, y0: number, y1: number, inside: P): Surface[] {
  let tris = [
    makeSurface([p[0], y0, p[1]], [q[0], y1, q[1]], [q[0], y0, q[1]])!,
    makeSurface([p[0], y0, p[1]], [p[0], y1, p[1]], [q[0], y1, q[1]])!,
  ];
  const mid: P = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const out = (mid[0] - inside[0]) * tris[0].normal.x + (mid[1] - inside[1]) * tris[0].normal.z;
  if (out < 0) {
    tris = [
      makeSurface([p[0], y0, p[1]], [q[0], y0, q[1]], [q[0], y1, q[1]])!,
      makeSurface([p[0], y0, p[1]], [q[0], y1, q[1]], [p[0], y1, p[1]])!,
    ];
  }
  return tris.map((t, i) => ({ ...t, address: nextAddr++, index: nextAddr + i }));
}

const ground = (): Surface[] => [
  makeSurface([-1000, 0, -1000], [-1000, 0, 1000], [1000, 0, 1000], { address: 0x100, index: 1 })!,
  makeSurface([-1000, 0, -1000], [1000, 0, 1000], [1000, 0, -1000], { address: 0x130, index: 2 })!,
];

/** A post `length` long and `width` thick, turned `deg` from the Z axis. */
function post(deg: number, length = 200, width = 72) {
  const t = (deg * Math.PI) / 180;
  const u: P = [Math.sin(t), Math.cos(t)];
  const v: P = [Math.cos(t), -Math.sin(t)];
  const at = (a: number, b: number): P => [a * u[0] + b * v[0], a * u[1] + b * v[1]];
  const [a, b, c, d] = [
    at(length / 2, -width / 2),
    at(length / 2, width / 2),
    at(-length / 2, width / 2),
    at(-length / 2, -width / 2),
  ];
  const o: P = [0, 0];
  const end = face(a, b, 0, 300, o); // facing +u
  return { u, end, all: [...end, ...face(b, c, 0, 300, o), ...face(c, d, 0, 300, o), ...face(d, a, 0, 300, o)] };
}

describe("findWallLeak", () => {
  it("finds the strip at the end a diagonal wall's push leans toward", () => {
    const p = post(34);
    const surfaces = [...ground(), ...p.all];
    const partition = new SpatialPartition(surfaces);
    const leaks = p.end.map((w) => findWallLeak(partition, w, { radius: 50 })).filter((l) => l);
    expect(leaks.length).toBeGreaterThan(0);
    const leak = leaks[0]!;
    expect(leak.kind).toBe("leaky-wall");
    expect(leak.leakDepth!).toBeGreaterThan(10);
    // The face's normal leans toward +X, so the strip is at its +X end.
    const xs = p.end[0].vertices.map((q) => q[0]);
    const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
    for (const c of leak.columns) expect(c.x).toBeGreaterThan(mid);
    // ...and in front of the face, within the push radius.
    for (const c of leak.columns) {
      const off = p.end[0].normal.x * (c.x + 0.5) + p.end[0].normal.z * (c.z + 0.5) + p.end[0].originOffset;
      expect(off).toBeGreaterThan(0);
      expect(off).toBeLessThan(50);
    }
  });

  it("leaves walls along the axes alone", () => {
    const p = post(0);
    const partition = new SpatialPartition([...ground(), ...p.all]);
    for (const w of p.all) expect(findWallLeak(partition, w, { radius: 50 })).toBeNull();
  });

  it("leaves a long wall's joins alone: the next piece catches Mario", () => {
    // One diagonal wall in four coplanar pieces; only its two far ends are free.
    const t = (30 * Math.PI) / 180;
    const pts: P[] = [0, 1, 2, 3, 4].map((i) => [(i - 2) * 120 * Math.cos(t), (i - 2) * 120 * -Math.sin(t)]);
    const pieces = [0, 1, 2, 3].map((i) => face(pts[i], pts[i + 1], 0, 300, [-100, -200]));
    const partition = new SpatialPartition([...ground(), ...pieces.flat()]);
    // The two middle pieces have neighbours at both ends.
    for (const w of [...pieces[1], ...pieces[2]]) {
      expect(findWallLeak(partition, w, { radius: 50 })).toBeNull();
    }
  });

  it("measures how much of the face the strip covers", () => {
    // A 72-wide post face at 34°: the strip (~50·tan 34° ≈ 34) is about half.
    const p = post(34);
    const all = [...ground(), ...p.all];
    const partition = new SpatialPartition(all);
    const leak = p.end.map((w) => findWallLeak(partition, w, { radius: 50, walls: all })).find((l) => l)!;
    expect(leak.leakShare!).toBeGreaterThan(0.33);
    expect(leak.leakShare!).toBeLessThan(0.75);
    // A long wall's free end: the same strip, a small part of the face.
    const t = (34 * Math.PI) / 180;
    const pts: P[] = [0, 1, 2, 3, 4].map((i) => [(i - 2) * 120 * Math.cos(t), (i - 2) * 120 * -Math.sin(t)]);
    const pieces = [0, 1, 2, 3].map((i) => face(pts[i], pts[i + 1], 0, 300, [-100, -200])).flat();
    const wall = [...ground(), ...pieces];
    const wp = new SpatialPartition(wall);
    const ends = pieces.map((w) => findWallLeak(wp, w, { radius: 50, walls: wall })).filter((l) => l);
    expect(ends.length).toBeGreaterThan(0);
    for (const l of ends) expect(l!.leakShare!).toBeLessThan(1 / 3);
  });

  it("shows up in the probe as its own kind", () => {
    const p = post(34);
    const result = findInvisibleWalls([...ground(), ...p.all]);
    const leaky = result.segments.filter((s) => s.kind === "leaky-wall");
    expect(leaky.length).toBeGreaterThan(0);
    const off = findInvisibleWalls([...ground(), ...p.all], { leakyWalls: false });
    expect(off.segments.some((s) => s.kind === "leaky-wall")).toBe(false);
  });
});
