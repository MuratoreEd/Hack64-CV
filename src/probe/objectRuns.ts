// Probing around objects, one set of objects at a time.
//
// A column's verdict depends only on the surfaces within probeReach of it
// (see probeReach), so the only objects that matter to a column are the ones
// whose region (their XZ extent grown by that reach) covers it. Label every
// column with that set — its signature — and the level around the objects
// splits into patches that each depend on one set of objects and nothing
// else.
//
// So each signature present gets a run of its own: the objects of the set,
// the level geometry near them, over the box where all their regions meet
// (every column of that signature lies in it). From that run only the
// columns whose signature is exactly that set are kept: inside the box but
// also within some other object's region, a column needs that object too,
// and gets it from its own signature's run.
//
// Why bother: a run's inputs are its own objects' surfaces only. A platform
// alone in its patch is probed (and cached) on its own pose, whatever its
// neighbours are doing, so one that comes back to a pose it was in before is
// a cache hit. Fusing overlapping objects into one group (objectGroups) made
// a group's pose the combination of all its members', which in a level full
// of moving parts never repeats. Overlap patches still depend on several
// objects, but they are small.

import type { Surface } from "../collision/surface";
import type { InvisibleWallSegment, ProbeRegion } from "./invisibleWalls";

/** One run: a set of objects and where its columns can be. */
export interface ObjectRun {
  /** The set, owners ascending, joined with "," (also its signature). */
  owners: string;
  /** Where all of their regions meet. */
  region: ProbeRegion;
  /** Their surfaces, in list order. */
  surfaces: Surface[];
}

export interface ObjectArrangement {
  /** One region per object. Together: every column an object can change. */
  boxes: ProbeRegion[];
  /** One run per signature present. */
  runs: ObjectRun[];
  /** The signature of column (x, z): "" when no object reaches it. */
  signatureAt(x: number, z: number): string;
}

/** Largest i with sorted[i] <= v, or -1. */
function floorIndex(sorted: readonly number[], v: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= v) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Label the level around these object surfaces (see the top of the file). */
export function arrangeObjects(surfaces: readonly Surface[], margin: number): ObjectArrangement {
  const extent = new Map<number, ProbeRegion>();
  for (const s of surfaces) {
    let r = extent.get(s.object);
    if (!r) {
      r = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
      extent.set(s.object, r);
    }
    for (const p of s.vertices) {
      if (p[0] < r.minX) r.minX = p[0];
      if (p[0] > r.maxX) r.maxX = p[0];
      if (p[2] < r.minZ) r.minZ = p[2];
      if (p[2] > r.maxZ) r.maxZ = p[2];
    }
  }
  const owners = [...extent.keys()].sort((a, b) => (a >>> 0) - (b >>> 0));
  // Integer boxes, as regionsAround grows them.
  const boxes = owners.map((o) => {
    const r = extent.get(o)!;
    return {
      minX: Math.floor(r.minX - margin),
      maxX: Math.ceil(r.maxX + margin),
      minZ: Math.floor(r.minZ - margin),
      maxZ: Math.ceil(r.maxZ + margin),
    };
  });

  // The boxes cut the plane into cells of constant signature: [xs[i],
  // xs[i+1]) × [zs[j], zs[j+1]) (box edges inclusive, so a box ends at max+1).
  const uniq = (v: number[]) => [...new Set(v)].sort((a, b) => a - b);
  const xs = uniq(boxes.flatMap((b) => [b.minX, b.maxX + 1]));
  const zs = uniq(boxes.flatMap((b) => [b.minZ, b.maxZ + 1]));
  const nx = Math.max(0, xs.length - 1);
  const nz = Math.max(0, zs.length - 1);
  const grid = new Int32Array(nx * nz).fill(-1);
  const sigIndex = new Map<string, number>();
  const sigMembers: number[][] = [];
  for (let i = 0; i < nx; i++) {
    const x = xs[i];
    // The boxes spanning this x (runs every object update: keep it cheap).
    const spanning: number[] = [];
    boxes.forEach((b, k) => {
      if (x >= b.minX && x <= b.maxX) spanning.push(k);
    });
    if (spanning.length === 0) continue;
    for (let j = 0; j < nz; j++) {
      const z = zs[j];
      const members: number[] = [];
      for (const k of spanning) {
        if (z >= boxes[k].minZ && z <= boxes[k].maxZ) members.push(k);
      }
      if (members.length === 0) continue;
      const key = members.map((k) => owners[k] >>> 0).join(",");
      let id = sigIndex.get(key);
      if (id === undefined) {
        id = sigMembers.length;
        sigIndex.set(key, id);
        sigMembers.push(members);
      }
      grid[i * nz + j] = id;
    }
  }
  const keys = [...sigIndex.keys()];

  const byOwner = new Map<number, Surface[]>();
  for (const s of surfaces) {
    let l = byOwner.get(s.object);
    if (!l) byOwner.set(s.object, (l = []));
    l.push(s);
  }
  const runs: ObjectRun[] = sigMembers.map((members, id) => {
    const set = new Set(members.map((k) => owners[k]));
    const region = {
      minX: Math.max(...members.map((k) => boxes[k].minX)),
      maxX: Math.min(...members.map((k) => boxes[k].maxX)),
      minZ: Math.max(...members.map((k) => boxes[k].minZ)),
      maxZ: Math.min(...members.map((k) => boxes[k].maxZ)),
    };
    return {
      owners: keys[id],
      region,
      surfaces: surfaces.filter((s) => set.has(s.object)),
    };
  });

  return {
    boxes,
    runs,
    signatureAt(x, z) {
      const i = floorIndex(xs, x);
      const j = floorIndex(zs, z);
      if (i < 0 || j < 0 || i >= nx || j >= nz) return "";
      const id = grid[i * nz + j];
      return id < 0 ? "" : keys[id];
    },
  };
}

/** Segments kept from one run, and what they were cut from (to hand back the
 * same object while nothing changed, so a pick survives a redraw). */
export type CutMemo = Map<InvisibleWallSegment, { count: number; seg: InvisibleWallSegment }>;

/** Only the columns `keep` accepts, as segments (empty ones dropped, extents
 * recomputed). With a memo, a segment cut the same way as last time is the
 * same object as last time. */
export function cutSegments(
  segments: readonly InvisibleWallSegment[],
  keep: (x: number, z: number) => boolean,
  memo?: CutMemo,
  next?: CutMemo,
): InvisibleWallSegment[] {
  const out: InvisibleWallSegment[] = [];
  for (const seg of segments) {
    const columns = seg.columns.filter((c) => keep(c.x, c.z));
    if (columns.length === 0) continue;
    if (columns.length === seg.columns.length) {
      out.push(seg);
      continue;
    }
    const last = memo?.get(seg);
    let cut: InvisibleWallSegment;
    if (last && last.count === columns.length) cut = last.seg;
    else {
      let yLow = Infinity;
      let yHigh = -Infinity;
      for (const c of columns) {
        yLow = Math.min(yLow, c.yLow);
        yHigh = Math.max(yHigh, c.yHigh);
      }
      cut = { ...seg, columns, yLow, yHigh, samples: columns.length };
    }
    next?.set(seg, { count: columns.length, seg: cut });
    out.push(cut);
  }
  return out;
}

/** The columns a run's result is right about, under an arrangement. */
export function runColumns(
  arrangement: ObjectArrangement,
  owners: string,
  segments: readonly InvisibleWallSegment[],
  memo?: CutMemo,
  next?: CutMemo,
): InvisibleWallSegment[] {
  return cutSegments(segments, (x, z) => arrangement.signatureAt(x, z) === owners, memo, next);
}
