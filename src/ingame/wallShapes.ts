// Invisible walls as few, large four-cornered pieces, for the game to draw.
//
// The viewer shows a wall as the exact cells the probe proved blocked: a box
// per cell, thousands along a diagonal edge. The game has to draw its copy
// thirty times a second, so there each run of cells becomes an upright sheet
// through their middles, bent only where the run (or its height) really
// bends. A sheet stays within TOLERANCE world units of the cells it stands
// for. Leaky walls are the strip on the wall itself, as in the viewer's 2D.

import { columnSpan } from "../collision/queries";
import type { InvisibleWallKind, InvisibleWallSegment } from "../probe/invisibleWalls";
import type { WallGroup } from "../net/protocol";

/** How far a sheet may stray from the cells it stands for, world units. */
export const TOLERANCE = 4;

interface Post {
  x: number;
  z: number;
  low: number;
  high: number;
}

/** Four corners, in order round the edge: x, y, z each. */
export type Quad = number[];

/** The run's cells in order along it, at world size. */
function posts(s: InvisibleWallSegment, scale: number): Post[] {
  const middle = (c: number): number => {
    const [a, b] = columnSpan(c, scale);
    return ((a + b) / 2) * scale;
  };
  const dx = s.x1 - s.x0;
  const dz = s.z1 - s.z0;
  return s.columns
    .map((c) => ({ c, t: c.x * dx + c.z * dz }))
    .sort((a, b) => a.t - b.t)
    .map(({ c }) => ({ x: middle(c.x), z: middle(c.z), low: c.yLow * scale, high: c.yHigh * scale }));
}

/** How far post `p` is off the straight sheet from `a` to `b`. */
function strays(p: Post, a: Post, b: Post): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  const t = len2 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2)) : 0;
  const off = (u: number, v: number, w: number): number => Math.abs(u - (v + (w - v) * t));
  return Math.max(
    Math.hypot(p.x - a.x - dx * t, p.z - a.z - dz * t),
    off(p.low, a.low, b.low),
    off(p.high, a.high, b.high),
  );
}

function sheets(s: InvisibleWallSegment, scale: number): Quad[] {
  const run = posts(s, scale);
  const out: Quad[] = [];
  if (run.length === 0) return out;
  const half = scale / 2;
  const sheet = (a: Post, b: Post): void => {
    // Out to the far sides of the end cells, not just their middles.
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const [ux, uz] = len ? [(b.x - a.x) / len, (b.z - a.z) / len] : [1, 0];
    const upright = (dx: number, dz: number, p: Post, q: Post): void => {
      out.push([
        p.x - dx, p.low, p.z - dz, q.x + dx, q.low, q.z + dz,
        q.x + dx, q.high, q.z + dz, p.x - dx, p.high, p.z - dz,
      ]);
    };
    const reach = Math.max(half, TOLERANCE - len / 2);
    upright(ux * reach, uz * reach, a, b);
    // A cell or two alone is a sliver: cross it, to be seen from any side.
    if (len + scale < 2 * TOLERANCE) {
      const m = { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2, low: Math.min(a.low, b.low), high: Math.max(a.high, b.high) };
      upright(-uz * reach, ux * reach, m, m);
    }
  };
  // Where cells are missing, or the height jumps, one sheet ends.
  const gap = 4 * scale + TOLERANCE;
  let from = 0;
  const fit = (i: number, j: number): void => {
    let worst = 0;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const d = strays(run[k], run[i], run[j]);
      if (d > worst) [worst, at] = [d, k];
    }
    if (worst <= TOLERANCE) sheet(run[i], run[j]);
    else {
      fit(i, at);
      fit(at, j);
    }
  };
  for (let i = 1; i <= run.length; i++) {
    const [p, q] = [run[i - 1], run[i]];
    const jump = (u: number, v: number): boolean =>
      Math.abs(u - v) > Math.max(TOLERANCE, 4 * Math.hypot(q.x - p.x, q.z - p.z));
    if (q && Math.hypot(q.x - p.x, q.z - p.z) <= gap && !jump(p.low, q.low) && !jump(p.high, q.high)) continue;
    if (i - 1 === from) sheet(p, p);
    else fit(from, i - 1);
    from = i;
  }
  return out;
}

/** The strip on the wall, lifted clear of it: triangles, two to a piece. */
function strip(tris: readonly number[], lift: readonly number[], scale: number): Quad[] {
  const out: Quad[] = [];
  for (let i = 0; i + 9 <= tris.length; i += 9) {
    const t = tris.slice(i, i + 9).map((v, k) => (v + lift[k % 3]) * scale);
    out.push([...t, ...t.slice(6, 9)]);
  }
  return out;
}

export function segmentQuads(s: InvisibleWallSegment, scale: number): Quad[] {
  return s.kind === "leaky-wall" && s.leakStrip?.length ? strip(s.leakStrip, s.leakLift ?? [0, 0, 0], scale) : sheets(s, scale);
}

/** What the bridge is to draw, by colour. Whole world units, as the game
 * keeps its own scenery. */
export function wallGroups(
  segments: readonly InvisibleWallSegment[],
  scale: number,
  colorOf: (kind: InvisibleWallKind) => number | null,
): WallGroup[] {
  const groups = new Map<InvisibleWallKind, WallGroup>();
  for (const s of segments) {
    const color = colorOf(s.kind);
    if (color === null) continue;
    let g = groups.get(s.kind);
    if (!g) groups.set(s.kind, (g = { color, quads: [] }));
    for (const q of segmentQuads(s, scale)) {
      for (const v of q) g.quads.push(Math.max(-32768, Math.min(32767, Math.round(v))));
    }
  }
  return [...groups.values()];
}
