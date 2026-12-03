// Where moving objects can wall Mario in: every blocked cell any pose of a
// group of objects produced, as far as the viewer has seen them move.
//
// The probe answers for the objects where they are now. A platform that
// swings, rotates or sinks makes different walls at every point of its
// motion, and the result on screen only ever shows one of them. Each probe
// result is kept here, per group of objects (their owners), and what
// isn't on screen right now is drawn as a separate, faded layer: "a moving
// object blocks Mario here at some point".
//
// Only blocks an object takes part in count (its surface blocks, or Mario
// steps off one of its edges). Level geometry an object merely uncovers
// as it moves away is the level's wall, and the level layer already
// shows it where it stands.

import type { InvisibleWallSegment } from "../probe/invisibleWalls";
import { OBJECT_SURFACE_BASE, OBJECT_SURFACE_INDEX_BASE } from "./objectCollision";

interface Interval {
  yLow: number;
  yHigh: number;
  /** The result segment it came from: what the inspector describes. */
  from: InvisibleWallSegment;
}

/** Most intervals kept per group: a group that never repeats (everything in
 * one region, all moving) would otherwise grow without end. */
const MAX_INTERVALS = 200_000;

const EPS = 0.01;

/** Does an object take part in this block? */
export function objectBlock(seg: InvisibleWallSegment): boolean {
  return (
    (seg.blockerAddr >>> 0) >= OBJECT_SURFACE_BASE || seg.sourceIndex >= OBJECT_SURFACE_INDEX_BASE
  );
}

export class ObjectReach {
  private byOwners = new Map<string, { cells: Map<string, Interval[]>; size: number }>();
  /** Derived segments handed out last time, by the segment they came from,
   * so a pick survives a redraw that didn't change them. */
  private derived = new Map<InvisibleWallSegment, { count: number; seg: InvisibleWallSegment }>();

  /** Record one probe result of the group `owners`. */
  add(owners: string, segments: readonly InvisibleWallSegment[]): void {
    let g = this.byOwners.get(owners);
    if (!g) {
      g = { cells: new Map(), size: 0 };
      this.byOwners.set(owners, g);
    }
    for (const seg of segments) {
      if (!objectBlock(seg)) continue;
      for (const c of seg.columns) {
        if (g.size >= MAX_INTERVALS) return;
        const key = `${c.x},${c.z}`;
        let list = g.cells.get(key);
        if (!list) g.cells.set(key, (list = []));
        if (list.some((i) => Math.abs(i.yLow - c.yLow) < EPS && Math.abs(i.yHigh - c.yHigh) < EPS)) {
          continue;
        }
        list.push({ yLow: c.yLow, yHigh: c.yHigh, from: seg });
        g.size++;
      }
    }
  }

  /**
   * The reach of the groups `present` accepts that isn't already on screen in
   * `shown`, as segments (one per result segment it came from, keeping its
   * blocker and source for the inspector).
   */
  view(
    present: (owners: string) => boolean,
    shown: readonly InvisibleWallSegment[],
  ): InvisibleWallSegment[] {
    const covered = new Map<string, { yLow: number; yHigh: number }[]>();
    for (const s of shown) {
      for (const c of s.columns) {
        const key = `${c.x},${c.z}`;
        let list = covered.get(key);
        if (!list) covered.set(key, (list = []));
        list.push(c);
      }
    }
    const isCovered = (key: string, i: Interval): boolean =>
      covered.get(key)?.some((c) => c.yLow <= i.yLow + EPS && c.yHigh >= i.yHigh - EPS) ?? false;

    const bySource = new Map<InvisibleWallSegment, InvisibleWallSegment["columns"]>();
    const seen = new Set<string>();
    for (const [owners, g] of this.byOwners) {
      if (!present(owners)) continue;
      for (const [key, list] of g.cells) {
        for (const i of list) {
          if (isCovered(key, i)) continue;
          const id = `${key},${i.yLow.toFixed(2)},${i.yHigh.toFixed(2)}`;
          if (seen.has(id)) continue; // two groups' reach can overlap
          seen.add(id);
          const [x, z] = key.split(",").map(Number);
          let cols = bySource.get(i.from);
          if (!cols) bySource.set(i.from, (cols = []));
          cols.push({ x, z, yLow: i.yLow, yHigh: i.yHigh });
        }
      }
    }
    const out: InvisibleWallSegment[] = [];
    const derived = new Map<InvisibleWallSegment, { count: number; seg: InvisibleWallSegment }>();
    for (const [from, columns] of bySource) {
      const last = this.derived.get(from);
      let seg: InvisibleWallSegment;
      if (last && last.count === columns.length) seg = last.seg;
      else {
        let yLow = Infinity;
        let yHigh = -Infinity;
        for (const c of columns) {
          yLow = Math.min(yLow, c.yLow);
          yHigh = Math.max(yHigh, c.yHigh);
        }
        seg = { ...from, columns, yLow, yHigh, samples: columns.length };
      }
      derived.set(from, { count: columns.length, seg });
      out.push(seg);
    }
    this.derived = derived;
    return out;
  }

  clear(): void {
    this.byOwners.clear();
    this.derived.clear();
  }
}
