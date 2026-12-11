// Leaky wall edges: where a wall lets Mario in closer than it should.
//
// find_wall_collisions doesn't measure how far Mario is from a wall
// triangle. It checks the distance to the wall's PLANE (within the push
// radius, either side), and then whether Mario's centre lines up with the
// triangle — on ONE horizontal axis only: X for a wall facing mostly ±Z, Z
// for one facing mostly ±X (SURFACE_FLAG_X_PROJECTION), plus height. True
// distance along the face never enters into it.
//
// The push then moves Mario out along the wall's normal. On a wall that runs
// straight along X or Z, that move is perpendicular to the axis checked and
// changes nothing. On a diagonal wall the normal leans along that axis, so
// the push also moves Mario's centre along it — and near the end of the wall
// it leans toward, the push carries him past the wall's extent on that axis.
// The next frame the wall no longer sees him, so he walks in freely until he
// is deep enough to line up again, gets pushed out, and so on: he clips in
// and bounces out. The strip this happens over is 50·|lean| world units of
// that axis at that end (up to ~35 for a 45° wall).
//
// On a long wall the neighbouring triangle picks Mario up where this one lets
// go, so it only shows at a free edge: outside corners, the ends of walls,
// thin posts. Rather than reason about neighbours, each candidate point is
// put to the game's own wall query (the faithful port, every wall in the
// cell): a point in front of the face, within the push radius, that NO wall
// pushes, is a leak.

import type { Surface } from "../collision/surface";
import type { SpatialPartition } from "../collision/partition";
import type { InvisibleWallSegment } from "./invisibleWalls";

/** How far in front of its face a leaky strip is drawn, past the face's own
 * unevenness (collision units). Textured models stand up to ~2 units off
 * their collision (BoB's posts); 3 keeps the strip in front of those too,
 * still flush to the eye next to Mario's 50-unit radius. */
export const STRIP_LIFT = 3;

export interface LeakOptions {
  /** Wall-push radius, collision units (world 50 / scale). */
  radius: number;
  /** Only keep a leak that lets Mario's centre this far past where the wall
   * should hold him (collision units). Default: a fifth of the radius. */
  minDepth?: number;
  /** Only report these columns (a regional run). */
  keep?: (x: number, z: number) => boolean;
  /** Every wall of the level: the ones in this wall's plane make up the face
   * it is part of, to measure how much of it the strip covers. Default:
   * just the wall itself. */
  walls?: readonly Surface[];
}

/** The walls in (nearly) the same plane as `wall`, itself included. Two
 * triangles of one flat face rarely share a plane exactly: their vertices
 * are whole numbers, so their normals differ in the third decimal. */
function coplanarWith(wall: Surface, walls: readonly Surface[]): Surface[] {
  const n = wall.normal;
  const v = wall.vertices;
  const cx = (v[0][0] + v[1][0] + v[2][0]) / 3;
  const cy = (v[0][1] + v[1][1] + v[2][1]) / 3;
  const cz = (v[0][2] + v[1][2] + v[2][2]) / 3;
  const out: Surface[] = [];
  for (const w of walls) {
    if (w === wall) {
      out.push(w);
      continue;
    }
    const m = w.normal;
    if (n.x * m.x + n.y * m.y + n.z * m.z < 0.998) continue;
    if (Math.abs(m.x * cx + m.y * cy + m.z * cz + w.originOffset) > 2) continue;
    out.push(w);
  }
  return out;
}

/** How far the face runs from (ex, ez) along (tx, tz) at height y: the union
 * of the coplanar walls' cross-sections that reaches back to the end. */
function faceRun(
  walls: readonly Surface[],
  y: number,
  ex: number,
  ez: number,
  tx: number,
  tz: number,
): number {
  const spans: [number, number][] = [];
  for (const w of walls) {
    const seg = crossSection(w, y);
    if (!seg) continue;
    const a = (seg[0] - ex) * tx + (seg[1] - ez) * tz;
    const b = (seg[2] - ex) * tx + (seg[3] - ez) * tz;
    spans.push([Math.min(a, b), Math.max(a, b)]);
  }
  spans.sort((p, q) => p[0] - q[0]);
  let end = 0;
  for (const [a, b] of spans) {
    if (a > end + 1) break;
    if (b > end) end = b;
  }
  return end;
}

/** Where a horizontal plane cuts the triangle: a segment in XZ, or null. */
function crossSection(s: Surface, y: number): [number, number, number, number] | null {
  const pts: [number, number][] = [];
  for (let i = 0; i < 3; i++) {
    const a = s.vertices[i];
    const b = s.vertices[(i + 1) % 3];
    if ((a[1] - y) * (b[1] - y) > 0 || a[1] === b[1]) continue;
    const t = (y - a[1]) / (b[1] - a[1]);
    pts.push([a[0] + t * (b[0] - a[0]), a[2] + t * (b[2] - a[2])]);
  }
  if (pts.length < 2) return null;
  // Two distinct crossings (a vertex at y shows up twice): the farthest pair.
  let best: [number, number, number, number] | null = null;
  let bestLen = 0;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const len = Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]);
      if (len > bestLen) {
        bestLen = len;
        best = [pts[i][0], pts[i][1], pts[j][0], pts[j][1]];
      }
    }
  }
  return bestLen > 0.5 ? best : null;
}

/**
 * The leaky strip at the free end of one wall triangle, as a segment of kind
 * "leaky-wall" (its columns: the cells in front of the face Mario's centre
 * can reach unpushed, over the band of the wall's height where it can), or
 * null when the wall holds Mario everywhere along it.
 */
export function findWallLeak(
  partition: SpatialPartition,
  wall: Surface,
  opts: LeakOptions,
): InvisibleWallSegment | null {
  const r = opts.radius;
  const minDepth = opts.minDepth ?? r / 5;
  const n = wall.normal;
  const hl = Math.hypot(n.x, n.z);
  if (hl < 0.5) return null;
  const hx = n.x / hl;
  const hz = n.z / hl;
  // The axis the game lines Mario up on, and how far the push leans along it.
  const lean = wall.xProjection ? hz : hx;
  // Too straight to matter: the strip would be under a unit wide.
  if (Math.abs(lean) * r < 0.75) return null;

  const ys = wall.vertices.map((v) => v[1]);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (maxY - minY < 1) return null;

  /** Is Mario's centre at (x, y, z) pushed by any wall? */
  const pushed = (x: number, y: number, z: number): boolean =>
    partition.findWallCollisions(x, y, z, 0, r).numWalls > 0;
  /** The plane offset the game measures (positive in front). */
  const offsetAt = (x: number, y: number, z: number): number =>
    n.x * x + n.y * y + n.z * z + wall.originOffset;

  /** The strip at height y: its end E, the unit vector from E into the wall,
   * the wall's length there, and how far in from E the leak can reach. */
  const strip = (y: number) => {
    const seg = crossSection(wall, y);
    if (!seg) return null;
    const [x0, z0, x1, z1] = seg;
    // The end the normal leans toward on the checked axis.
    const a0 = wall.xProjection ? z0 : x0;
    const a1 = wall.xProjection ? z1 : x1;
    const firstIsEnd = Math.sign(lean) * (a0 - a1) > 0;
    const [ex, ez, fx, fz] = firstIsEnd ? [x0, z0, x1, z1] : [x1, z1, x0, z0];
    const len = Math.hypot(fx - ex, fz - ez);
    const tx = (fx - ex) / len;
    const tz = (fz - ez) / len;
    const along = Math.abs(wall.xProjection ? tz : tx);
    if (along < 1e-3) return null;
    const reach = Math.min(len, (r * Math.abs(lean)) / along + 1);
    return { ex, ez, tx, tz, len, along, reach };
  };

  // Quick screen: a few points well inside where the strip would be, at two
  // heights. A wall whose free end is covered by its neighbour (nearly every
  // wall in a level) has none unpushed, and is done after six queries.
  let suspect = false;
  for (const f of [1 / 3, 2 / 3]) {
    const y = minY + f * (maxY - minY);
    const s = strip(y);
    if (!s) continue;
    for (const d of [0.3 * r, 0.6 * r, 0.9 * r]) {
      // Halfway into the strip at this depth (it is d·|lean|/along wide).
      const into = Math.min(s.len, (0.5 * d * Math.abs(lean)) / s.along);
      const x = s.ex + s.tx * into + hx * d;
      const z = s.ez + s.tz * into + hz * d;
      if (!pushed(x, y, z)) {
        suspect = true;
        break;
      }
    }
    if (suspect) break;
  }
  if (!suspect) return null;

  // The full scan: every cell over the strip, at heights up the wall.
  const levels = Math.max(2, Math.min(8, Math.ceil((maxY - minY) / r)));
  const halfBand = (maxY - minY) / levels / 2;
  const cells = new Map<string, { x: number; z: number; yLow: number; yHigh: number }>();
  let samples = 0;
  let deepest = 0;
  let endX = 0;
  let endZ = 0;
  // How wide the strip is along the face, and the largest share of the face
  // it covers at any height it leaks at.
  const width = (r * Math.abs(lean)) / Math.abs(wall.xProjection ? hx : hz);
  let share = 0;
  let coplanar: Surface[] | null = null;
  for (let k = 0; k < levels; k++) {
    const y = minY + ((k + 0.5) / levels) * (maxY - minY);
    const s = strip(y);
    if (!s) continue;
    endX = s.ex;
    endZ = s.ez;
    let leaksHere = false;
    // Bounding box of the parallelogram E + [0, reach]·t + [0, r]·h.
    const cx = [s.ex, s.ex + s.tx * s.reach, s.ex + hx * r, s.ex + s.tx * s.reach + hx * r];
    const cz = [s.ez, s.ez + s.tz * s.reach, s.ez + hz * r, s.ez + s.tz * s.reach + hz * r];
    const x0 = Math.floor(Math.min(...cx));
    const x1 = Math.floor(Math.max(...cx));
    const z0 = Math.floor(Math.min(...cz));
    const z1 = Math.floor(Math.max(...cz));
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        if (opts.keep && !opts.keep(x, z)) continue;
        const px = x + 0.5;
        const pz = z + 0.5;
        // In front of the face, within the push radius…
        const off = offsetAt(px, y, pz);
        if (off <= 0 || off >= r) continue;
        // …and squarely in front of it (the foot lies on the wall)…
        const foot = (px - s.ex) * s.tx + (pz - s.ez) * s.tz;
        if (foot < 0 || foot > s.len) continue;
        // …somewhere Mario can be (a floor under him)…
        if (!partition.findFloor(x, y, z).surface) continue;
        // …yet nothing pushes him.
        if (pushed(px, y, pz)) continue;
        samples++;
        leaksHere = true;
        deepest = Math.max(deepest, r - off);
        const key = `${x},${z}`;
        const lo = Math.max(minY, y - halfBand);
        const hi = Math.min(maxY, y + halfBand);
        const c = cells.get(key);
        if (c) {
          c.yLow = Math.min(c.yLow, lo);
          c.yHigh = Math.max(c.yHigh, hi);
        } else cells.set(key, { x, z, yLow: lo, yHigh: hi });
      }
    }
    if (leaksHere) {
      coplanar ??= opts.walls ? coplanarWith(wall, opts.walls) : [wall];
      const run = faceRun(coplanar, y, s.ex, s.ez, s.tx, s.tz);
      share = Math.max(share, run > 0 ? Math.min(1, width / run) : 1);
    }
  }
  if (cells.size === 0 || deepest < minDepth) return null;
  const columns = [...cells.values()];
  const yLow = Math.min(...columns.map((c) => c.yLow));
  const yHigh = Math.max(...columns.map((c) => c.yHigh));

  // The strip on the face: between yLow and yHigh, the part of the face
  // within `width` of its leaky end. The end runs along a triangle edge, so
  // between vertex heights it moves linearly; bands cut at those heights (and
  // a few more, where the face narrows under the strip's width) trace it.
  const leakStrip: number[] = [];
  const cuts = [yLow, yHigh, ...ys.filter((y) => y > yLow && y < yHigh)].sort((a, b) => a - b);
  const eps = 1e-3;
  // The strip runs on across the face, not just this triangle: from this
  // wall's end (the face's free end, where it leaks) over every wall in its
  // plane, as far as the strip is wide or the face goes.
  coplanar ??= opts.walls ? coplanarWith(wall, opts.walls) : [wall];
  const face = coplanar;
  const at = (y: number) => {
    const s = strip(y);
    if (!s) return null;
    const w = Math.min(width, Math.max(s.len, faceRun(face, y, s.ex, s.ez, s.tx, s.tz)));
    return [s.ex, y, s.ez, s.ex + s.tx * w, y, s.ez + s.tz * w];
  };
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [ya, yb] = [cuts[i], cuts[i + 1]];
    if (yb - ya < eps * 4) continue;
    const pieces = 4;
    for (let k = 0; k < pieces; k++) {
      const y0 = ya + ((yb - ya) * k) / pieces;
      const y1 = ya + ((yb - ya) * (k + 1)) / pieces;
      const a = at(k === 0 ? y0 + eps : y0);
      const b = at(k === pieces - 1 ? y1 - eps : y1);
      if (!a || !b) continue;
      // Corners at the band's true heights (the nudge only keeps the cut
      // off a vertex, where the cross-section degenerates).
      a[1] = a[4] = y0;
      b[1] = b[4] = y1;
      leakStrip.push(
        a[0], a[1], a[2], a[3], a[4], a[5], b[3], b[4], b[5],
        a[0], a[1], a[2], b[3], b[4], b[5], b[0], b[1], b[2],
      );
    }
  }
  // Lift the strip off the face, so it's drawn in front of the wall and not
  // fighting it for the same depth. The face's other triangles are only
  // nearly in this wall's plane (whole-number vertices; up to 2 units off,
  // see coplanarWith), and the strip runs over them: clear the furthest any
  // of them stands in front of it, then STRIP_LIFT more.
  let lift = 0;
  for (let k = 0; k < leakStrip.length; k += 3) {
    for (const w of face) {
      const m = w.normal;
      const behind = -(m.x * leakStrip[k] + m.y * leakStrip[k + 1] + m.z * leakStrip[k + 2] + w.originOffset);
      if (behind > lift) lift = behind;
    }
  }
  lift = Math.min(lift, 3) + STRIP_LIFT;
  for (let k = 0; k < leakStrip.length; k += 3) {
    leakStrip[k] += n.x * lift;
    leakStrip[k + 1] += n.y * lift;
    leakStrip[k + 2] += n.z * lift;
  }
  return {
    x0: endX,
    z0: endZ,
    x1: endX,
    z1: endZ,
    yBase: minY,
    yLow,
    yHigh,
    kind: "leaky-wall",
    blockerAddr: wall.address,
    sourceIndex: wall.index,
    samples,
    leakDepth: deepest,
    leakWidth: width,
    leakShare: share,
    leakStrip,
    columns,
  };
}
