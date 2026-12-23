import { describe, it, expect } from "vitest";
import { makeSurface } from "../collision/geometry";
import {
  findInvisibleWalls,
  mergeSegments,
  objectGroups,
  probeReach,
  regionsAround,
  spliceRegions,
  surfacesNear,
} from "./invisibleWalls";
import type { InvisibleWallSegment } from "./invisibleWalls";
import type { Surface } from "../collision/surface";
import { SURFACE_INTANGIBLE } from "../collision/constants";

// A segment fixture on the XZ line the fields describe, with sane defaults.
const seg = (p: Partial<InvisibleWallSegment>): InvisibleWallSegment => ({
  x0: 0, z0: 0, x1: 0, z1: 0,
  yBase: 0, yLow: 0, yHigh: 100,
  kind: "out-of-bounds",
  blockerAddr: 0,
  sourceIndex: 0,
  samples: 1,
  columns: [],
  ...p,
});

// Ground: a 400×400 floor quad at y=0 spanning x,z ∈ [-200, 200].
const ground = (): Surface[] => [
  makeSurface([-200, 0, -200], [-200, 0, 200], [200, 0, 200], { address: 0x100 })!,
  makeSurface([-200, 0, -200], [200, 0, 200], [200, 0, -200], { address: 0x130 })!,
];

// A ceiling quad at height h covering the left half (x ∈ [-200, 0]).
// Ceiling winding must give normal.y < 0 (vertices clockwise seen from above).
const leftCeiling = (h: number): Surface[] => [
  makeSurface([-200, h, -200], [0, h, 200], [-200, h, 200], { address: 0x200 })!,
  makeSurface([-200, h, -200], [0, h, -200], [0, h, 200], { address: 0x230 })!,
];

// A ceiling quad at height h covering x ∈ [-200, leak]: its edge pokes `leak`
// units past the wall plane at x = 0 (pannen's truncation-misalignment setup,
// exaggerated). Whether that band is reachable depends on the wall-push radius.
const leakyCeiling = (h: number, leak: number): Surface[] => [
  makeSurface([-200, h, -200], [leak, h, 200], [-200, h, 200], { address: 0x200 })!,
  makeSurface([-200, h, -200], [leak, h, -200], [leak, h, 200], { address: 0x230 })!,
];

// A wall quad on the plane x=0, y ∈ [0, top], capping the ceiling's edge.
// Winding gives normal +x — facing the walkable approach side (x > 0), so the
// game's one-sided wall pushes actually stop Mario before the seam.
const capWall = (top = 200): Surface[] => [
  makeSurface([0, 0, -200], [0, top, 200], [0, 0, 200], { address: 0x300 })!,
  makeSurface([0, 0, -200], [0, top, -200], [0, top, 200], { address: 0x330 })!,
];

// The same quad wound the other way — normal −x, front pointing away from the
// approach. Engaged from behind, the push shoves Mario forward THROUGH the
// plane (toward the front), so this stops nothing and caps nothing.
const backWall = (): Surface[] => [
  makeSurface([0, 0, -200], [0, 0, 200], [0, 200, 200], { address: 0x300 })!,
  makeSurface([0, 0, -200], [0, 200, 200], [0, 200, -200], { address: 0x330 })!,
];

// A curb: a wall only 45 tall on x = 0 facing the approach. The ground step's
// UPPER push (+60) passes over it; only the lower (30, 24) push engages.
const curb = (): Surface[] => [
  makeSurface([0, 0, -200], [0, 45, 200], [0, 0, 200], { address: 0x380 })!,
  makeSurface([0, 0, -200], [0, 45, -200], [0, 45, 200], { address: 0x3b0 })!,
];

const probe = (surfaces: Surface[], opts = {}) =>
  findInvisibleWalls(surfaces, opts);

describe("findInvisibleWalls: exposed ceilings (ceiling-edge march)", () => {
  it("flags the exposed edge of a low ceiling with no capping wall", () => {
    const surfaces = [...ground(), ...leftCeiling(100)]; // gap 100 < 160 → blocked
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    expect(segments.length).toBeGreaterThan(0);
    // Anomalies must sit on the ceiling's exposed boundary x = 0, not the
    // outer edges (no walkable outside) or the interior diagonal (both blocked).
    for (const s of segments) {
      expect(Math.abs(s.x0)).toBeLessThanOrEqual(2);
      expect(Math.abs(s.x1)).toBeLessThanOrEqual(2);
      expect(s.yBase).toBeCloseTo(0, 3);
      // Mario (160) doesn't fit under the ceiling (100), so the pocket below
      // it is blocked too: the region reaches the floor, and with no floor
      // above the column it runs past all geometry to the sky cap.
      expect(s.yLow).toBeCloseTo(0, 3);
      expect(s.yHigh).toBeGreaterThan(100);
      expect([0x200, 0x230]).toContain(s.blockerAddr);
    }
    // Together the segments should span most of the z range of the edge.
    const zSpan = segments.reduce((acc, s) => acc + Math.abs(s.z1 - s.z0), 0);
    expect(zSpan).toBeGreaterThan(300);
  });

  it("records the unique blocked integer columns, for unit-cell rendering", () => {
    // The viewer draws one unit-footprint box per column, so columns must be
    // the deduplicated set of INTEGER cells the step was blocked at — both
    // triangles marching the shared rim contribute each cell exactly once.
    const surfaces = [...ground(), ...leftCeiling(100)];
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    for (const s of segments) {
      expect(s.columns.length).toBeGreaterThan(0);
      expect(s.columns.length).toBeLessThanOrEqual(s.samples);
      const seen = new Set<string>();
      for (const c of s.columns) {
        expect(Number.isInteger(c.x)).toBe(true);
        expect(Number.isInteger(c.z)).toBe(true);
        const key = `${c.x},${c.z}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        // Blocked cells sit at most 2 units past the marched line (the probe
        // tries perpendicular offsets 0..2), plus 0.5 for integer rounding.
        expect(Math.abs(c.x)).toBeLessThanOrEqual(2);
        expect(c.z).toBeGreaterThanOrEqual(Math.min(s.z0, s.z1) - 2.5);
        expect(c.z).toBeLessThanOrEqual(Math.max(s.z0, s.z1) + 2.5);
        expect(c.yLow).toBeCloseTo(s.yLow, 3);
        expect(c.yHigh).toBeCloseTo(s.yHigh, 3);
      }
    }
  });

  it("stays silent when a wall caps the seam (expected barrier)", () => {
    const surfaces = [...ground(), ...leftCeiling(100), ...capWall()];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("stays silent when a sub-height wall guards the seam (bridge rail)", () => {
    // A wall only 100 tall facing the approach: too short to cover Mario's
    // hitbox, but the game's floor+30/+60 pushes engage it, so walking Mario
    // is stopped by real wall collision — an expected barrier, not an anomaly
    // (verified live: bridge side rails ~106 above the deck were flagged when
    // height was required). The air pass does not fire either: its blocker
    // would be the flat roof, which the steepness gate excludes.
    const surfaces = [...ground(), ...leftCeiling(100), ...capWall(100)];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("ignores a back-facing wall on the seam (pass-through side)", () => {
    // Full-height wall whose front points AWAY from the approach: engaged
    // from behind, the push ejects Mario forward through the plane instead of
    // stopping him — the seam's exposed ceiling must still be reported
    // (verified live: a cliff-face sliver fronting the drop hid the rim's
    // floor crack from the probe).
    const surfaces = [...ground(), ...leftCeiling(100), ...backWall()];
    const segments = probe(surfaces).segments;
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      expect([0x200, 0x230]).toContain(s.blockerAddr);
    }
  });

  it("stays silent when the leak is shallower than the wall-push radius", () => {
    // Ceiling pokes 10 past its capping wall. The game resolves wall pushes
    // BEFORE the ceiling check (offset 60, radius 50): a step target inside
    // the band is pushed back to 50 from the plane — outside the leak — so no
    // step ever takes the ceiling verdict. No invisible wall exists.
    const surfaces = [...ground(), ...leakyCeiling(100, 10), ...capWall()];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("stays silent when a curb's lower push keeps Mario off a shallow leak", () => {
    // perform_ground_quarter_step pushes (30, 24) BEFORE (60, 50): walking at
    // the curb Mario is held 24 from it, so a ceiling leaking 20 past it is
    // never reached. Without the lower push this flagged ~400 columns.
    const surfaces = [...ground(), ...leakyCeiling(100, 20), ...curb()];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("flags a leak that outruns the curb's lower push", () => {
    // 30 > 24: the band between the push distance and the leak's edge is
    // reachable standing ground under a too-low ceiling.
    const surfaces = [...ground(), ...leakyCeiling(100, 30), ...curb()];
    const segments = probe(surfaces).segments;
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      for (const c of s.columns) expect(Math.abs(c.x - 30)).toBeLessThanOrEqual(2);
    }
  });

  it("flags the reachable band when the leak outruns the push radius", () => {
    // Leak 60 > radius 50: between the push distance and the ceiling edge
    // there is standable ground where the step is ceiling-blocked — a real
    // invisible wall along the edge.
    const surfaces = [...ground(), ...leakyCeiling(100, 60), ...capWall()];
    const segments = probe(surfaces).segments;
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      expect(Math.abs(s.x0 - 60)).toBeLessThanOrEqual(2);
      expect(Math.abs(s.x1 - 60)).toBeLessThanOrEqual(2);
      expect([0x200, 0x230]).toContain(s.blockerAddr);
    }
  });

  it("stays silent when the ceiling clears Mario's height", () => {
    // Gap 300 > 160: walking under is fine. The air pass stays out of it too —
    // the column above a FLAT roof is blocked in every SM64 level (find_floor
    // ignores ceilings), which is engine behavior beneath obvious geometry,
    // not a defect. Only wall-like (steep) ceilings reach the air pass.
    const surfaces = [...ground(), ...leftCeiling(300)];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("respects a scaled marioHeight (4× world-scale hack)", () => {
    // In a 4× hack the same ceiling at collision height 100 is 400 world units
    // up — far above Mario's 160-world hitbox (40 collision units).
    const surfaces = [...ground(), ...leftCeiling(100)];
    expect(probe(surfaces, { marioHeight: 40, ledgeGrace: 25 }).segments)
      .toEqual([]);
    // …while a genuinely low ceiling (30 < 40) still fires.
    const low = [...ground(), ...leftCeiling(30)];
    const hits = probe(low, { marioHeight: 40, ledgeGrace: 25 }).segments;
    expect(hits.length).toBeGreaterThan(0);
  });

  it("culls a sealed solid's interior (wall above Mario bounds the ceiling)", () => {
    // The live false positive, level 15 world (-5304, 1432, 812): a solid whose
    // underside (ceiling at 100) meets its own side wall exactly at the same
    // plane, with the wall spanning UPWARD from there — above Mario's +60 push
    // offset, so no wall engages and the seam looks uncapped. He really is
    // blocked (100 < 160 clearance), but by the visible overhang, and the region
    // then ran up through the solid's interior to its roof.
    //
    // Wall on x=0 from y=lo to y=hi, normal +x (facing the approach).
    const sideWall = (lo: number, hi: number): Surface[] => [
      makeSurface([0, lo, -200], [0, hi, 200], [0, lo, 200], { address: 0x340 })!,
      makeSurface([0, lo, -200], [0, hi, -200], [0, hi, 200], { address: 0x370 })!,
    ];
    // Roof of the solid, closing it off (and terminating the region).
    const roof: Surface[] = [
      makeSurface([-200, 400, -200], [-200, 400, 200], [0, 400, 200], { address: 0xa60 })!,
      makeSurface([-200, 400, -200], [0, 400, 200], [0, 400, -200], { address: 0xa90 })!,
    ];
    const sealed = [...ground(), ...leftCeiling(100), ...sideWall(100, 400), ...roof];

    // The wall never engages: pushes happen at floor+60 = 60, below its base.
    const raw = probe(sealed, { cullInsideSolid: false }).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    expect(raw.length).toBeGreaterThan(0);
    for (const s of raw) expect(s.yHigh).toBeCloseTo(400, 3); // into the solid

    // With culling on, the whole thing goes: every blocked column lies behind
    // the wall's front face.
    expect(probe(sealed).segments).toEqual([]);
  });

  it("keeps a LEAKED ceiling: approach and target are both outside the shell", () => {
    // The counterpart that must survive — same sealed-solid shape, but the
    // ceiling's footprint pokes 60 past the wall (beyond the 50 push radius),
    // so the blocked columns sit in open air beside the structure and the step
    // from the walkable side never crosses the wall plane.
    const sideWall = (lo: number, hi: number): Surface[] => [
      makeSurface([0, lo, -200], [0, hi, 200], [0, lo, 200], { address: 0x340 })!,
      makeSurface([0, lo, -200], [0, hi, -200], [0, hi, 200], { address: 0x370 })!,
    ];
    const leaked = [...ground(), ...leakyCeiling(100, 60), ...sideWall(100, 400)];
    const segments = probe(leaked).segments;
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      // Out at the leak's edge, past the wall — not inside the solid.
      expect(Math.abs(s.x0 - 60)).toBeLessThanOrEqual(2);
    }
  });

  it("skips dynamic and camera-only surfaces", () => {
    const dyn = leftCeiling(100).map((s) => ({ ...s, flags: s.flags | 1 }));
    expect(probe([...ground(), ...dyn]).segments).toEqual([]);
    const cam = leftCeiling(100).map((s) => ({ ...s, type: 0x0072 }));
    expect(probe([...ground(), ...cam]).segments).toEqual([]);
  });
});

describe("findInvisibleWalls under Frame's wall routine (one-sided, no over-push)", () => {
  const frame = (surfaces: Surface[]) => probe(surfaces, { walls: "frame" }).segments;
  const sideWall = (lo: number, hi: number): Surface[] => [
    makeSurface([0, lo, -200], [0, hi, 200], [0, lo, 200], { address: 0x340 })!,
    makeSurface([0, lo, -200], [0, hi, -200], [0, hi, 200], { address: 0x370 })!,
  ];

  it("still flags an uncapped exposed ceiling", () => {
    expect(frame([...ground(), ...leftCeiling(100)]).length).toBeGreaterThan(0);
  });

  it("a front-facing wall still caps its seam", () => {
    // One-sided walls never shove a target back out from behind, so this rests
    // on the approach check: Mario can't stand within the push radius of a face.
    expect(frame([...ground(), ...leftCeiling(100), ...capWall()])).toEqual([]);
    expect(frame([...ground(), ...leftCeiling(100), ...capWall(100)])).toEqual([]);
  });

  it("a back-facing wall caps nothing — the back side doesn't exist", () => {
    const segs = frame([...ground(), ...leftCeiling(100), ...backWall()]);
    expect(segs.length).toBeGreaterThan(0);
    for (const s of segs) expect([0x200, 0x230]).toContain(s.blockerAddr);
  });

  it("shallow leaks stay silent, deep leaks fire (face push and curb)", () => {
    expect(frame([...ground(), ...leakyCeiling(100, 10), ...capWall()])).toEqual([]);
    const deep = frame([...ground(), ...leakyCeiling(100, 60), ...capWall()]);
    expect(deep.length).toBeGreaterThan(0);
    for (const s of deep) for (const c of s.columns) expect(Math.abs(c.x - 60)).toBeLessThanOrEqual(2);
    expect(frame([...ground(), ...leakyCeiling(100, 20), ...curb()])).toEqual([]);
    expect(frame([...ground(), ...leakyCeiling(100, 30), ...curb()]).length).toBeGreaterThan(0);
  });

  it("a curb on a ledge rim stops Mario before the drop (the approach check)", () => {
    // Ledge floor at 500 (x <= 0) with a 45-tall curb on its rim facing the
    // ledge; below it a room (floor 0, ceiling 580) Mario would be walled out
    // of if he could step off. He can't: the curb holds him 24 back. The
    // blocked band starts at the room ceiling (580), ABOVE the curb, so the
    // sealed-solid cull can't see the curb — vanilla stays silent because its
    // two-sided push shoves the target back out; one-sided walls need the
    // approach check (Mario can't stand inside the curb's push radius).
    const ledge: Surface[] = [
      makeSurface([-200, 500, -200], [-200, 500, 200], [0, 500, 200], { address: 0x400 })!,
      makeSurface([-200, 500, -200], [0, 500, 200], [0, 500, -200], { address: 0x430 })!,
    ];
    const rimCurb: Surface[] = [
      makeSurface([0, 500, -200], [0, 500, 200], [0, 545, 200], { address: 0x480 })!,
      makeSurface([0, 500, -200], [0, 545, 200], [0, 545, -200], { address: 0x4b0 })!,
    ];
    const room: Surface[] = [
      makeSurface([0, 0, -200], [0, 0, 200], [400, 0, 200], { address: 0x500 })!,
      makeSurface([0, 0, -200], [400, 0, 200], [400, 0, -200], { address: 0x530 })!,
      makeSurface([0, 580, -200], [400, 580, 200], [0, 580, 200], { address: 0x600 })!,
      makeSurface([0, 580, -200], [400, 580, -200], [400, 580, 200], { address: 0x630 })!,
    ];
    expect(rimCurb[0].normal.x).toBeCloseTo(-1, 6); // faces the ledge
    const scene = [...ledge, ...rimCurb, ...room];
    expect(probe(scene).segments).toEqual([]); // vanilla
    expect(frame(scene)).toEqual([]);
    // Without the curb the drop IS walled (leave-ground under a too-low roof).
    expect(frame([...ledge, ...room]).length).toBeGreaterThan(0);
  });

  it("culls a sealed solid and keeps a leak beside one", () => {
    const roof: Surface[] = [
      makeSurface([-200, 400, -200], [-200, 400, 200], [0, 400, 200], { address: 0xa60 })!,
      makeSurface([-200, 400, -200], [0, 400, 200], [0, 400, -200], { address: 0xa90 })!,
    ];
    expect(frame([...ground(), ...leftCeiling(100), ...sideWall(100, 400), ...roof])).toEqual([]);
    const leaked = frame([...ground(), ...leakyCeiling(100, 60), ...sideWall(100, 400)]);
    expect(leaked.length).toBeGreaterThan(0);
    for (const s of leaked) expect(Math.abs(s.x0 - 60)).toBeLessThanOrEqual(2);
  });
});

describe("findInvisibleWalls: air-only walls (ceiling-edge air pass)", () => {
  it("stays silent above a flat roof with no floor on top", () => {
    // THE FLOOD REGRESSION. A free-standing roof at 300 with open air above
    // it and nothing to reset find_floor: airborne Mario over it IS blocked
    // (find_floor falls through to the ground, find_ceil comes back to the
    // roof). That is universal SM64 behavior under obvious geometry — every
    // roof in every level, vanilla included — not a defect. Reporting it
    // buried the real findings 14:1 on the user's level 15 (34233 of 36679
    // air columns came from ny ≈ −1 roofs). The steepness gate excludes it.
    const roofed = [...ground(), ...leftCeiling(300)];
    const air = probe(roofed).segments;
    expect(air).toEqual([]);
    // …and the ground pass over the same scene is untouched: lower the roof
    // under Mario's height and it fires exactly as before.
    expect(probe([...ground(), ...leftCeiling(100)]).segments.length)
      .toBeGreaterThan(0);
  });

  it("stays silent on a solid slab: the band ends at the landable deck", () => {
    // A bridge-like slab: ceiling underside at 300, floor deck at 310, same
    // footprint. Airborne Mario IS blocked at the slab's edge (head would
    // clip the deck) but that is the slab being solid, not an invisible
    // wall: find_floor resolves the deck right above the blocker's top, so
    // the blocked band ends within a hitbox of the geometry and the air pass
    // must not flag it.
    const deck: Surface[] = [
      makeSurface([-200, 310, -200], [-200, 310, 200], [0, 310, 200], { address: 0xb00 })!,
      makeSurface([-200, 310, -200], [0, 310, 200], [0, 310, -200], { address: 0xb30 })!,
    ];
    const surfaces = [...ground(), ...leftCeiling(300), ...deck];
    expect(probe(surfaces).segments).toEqual([]);
    // Also silent with the steepness gate opened all the way, proving the
    // deck rule carries this case on its own rather than riding on the gate.
    expect(probe(surfaces, { airMaxNormalY: -1.1 }).segments).toEqual([]);
  });

  it("flags a near-vertical ceiling far above its own top edge (live shape)", () => {
    // The live false negative, translated to the origin: a steep tri whose
    // normal.y is just past the ceiling threshold (−0.069), so a "wall" by
    // eye but a ceiling to the collision engine. Its footprint blocks
    // airborne Mario from its plane up to the sky — ~2800 units above the
    // tri's top vertex in the real level — while the 250+ gap under it lets
    // ground Mario walk through freely.
    const steep = makeSurface(
      [1, 256, 130], [203, 270, 103], [191, 474, 119],
      { address: 0xc00 },
    )!;
    expect(steep.kind).toBe("ceiling"); // precondition: classifier agrees
    const big = (): Surface[] => [
      makeSurface([-300, 0, -300], [-300, 0, 500], [500, 0, 500], { address: 0x100 })!,
      makeSurface([-300, 0, -300], [500, 0, 500], [500, 0, -300], { address: 0x130 })!,
    ];
    const segments = probe([...big(), steep]).segments;
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      expect(s.blockerAddr).toBe(0xc00);
      expect(s.yHigh).toBeGreaterThan(474); // past the tri's top, to the sky cap
    }
    // The wall must cover mid-air heights near the tri's face (the live
    // report: Mario floating in front of the face at mid-height, blocked).
    const cols = segments.flatMap((s) => s.columns);
    expect(cols.length).toBeGreaterThan(0);
    expect(cols.some((c) => c.yLow <= 380 && c.yHigh >= 380)).toBe(true);
  });
});

describe("findInvisibleWalls: ledges above roofed rooms (floor-edge march)", () => {
  // A ledge: upper floor at y=500 over x ∈ [-200, 0], lower floor at y=0 over
  // x ∈ [0, 400], and a ceiling at y=100 roofing the lower area. Walking off
  // the upper ledge is rejected by the leave-ground branch (ceiling below
  // Mario), even though nothing visible blocks the rim — the same
  // exposed-ceiling metric as the grounded case, reached from above.
  const upperFloor = (): Surface[] => [
    makeSurface([-200, 500, -200], [-200, 500, 200], [0, 500, 200], { address: 0x400 })!,
    makeSurface([-200, 500, -200], [0, 500, 200], [0, 500, -200], { address: 0x430 })!,
  ];
  const lowerFloor = (): Surface[] => [
    makeSurface([0, 0, -200], [0, 0, 200], [400, 0, 200], { address: 0x500 })!,
    makeSurface([0, 0, -200], [400, 0, 200], [400, 0, -200], { address: 0x530 })!,
  ];
  const lowerRoof = (): Surface[] => [
    makeSurface([0, 100, -200], [400, 100, 200], [0, 100, 200], { address: 0x600 })!,
    makeSurface([0, 100, -200], [400, 100, -200], [400, 100, 200], { address: 0x630 })!,
  ];

  it("flags the rim of a ledge above a roofed room", () => {
    const surfaces = [...upperFloor(), ...lowerFloor(), ...lowerRoof()];
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      // On the upper floor's drop-off edge at x = 0, standing at 500, blocked
      // by the roof at 100. The room below is only 100 tall (< 160), so the
      // blocked region reaches its floor and — with no floor above the roof
      // at that column — runs past the 500 ledge to the sky cap.
      expect(Math.abs(s.x0)).toBeLessThanOrEqual(2);
      expect(s.yBase).toBeCloseTo(500, 3);
      expect(s.yLow).toBeCloseTo(0, 3);
      expect(s.yHigh).toBeGreaterThan(500);
      expect([0x600, 0x630]).toContain(s.blockerAddr);
    }
  });

  it("attributes each column to the roof that actually blocks it", () => {
    // Same ledge, but the room below has TWO roofs meeting at z = 0. One
    // marched rim edge is blocked by both along its length; a segment must
    // never carry one roof's address over columns the other one blocks.
    const roofA: Surface[] = [
      makeSurface([0, 100, -200], [400, 100, 0], [0, 100, 0], { address: 0x640 })!,
      makeSurface([0, 100, -200], [400, 100, -200], [400, 100, 0], { address: 0x670 })!,
    ];
    const roofB: Surface[] = [
      makeSurface([0, 100, 0], [400, 100, 200], [0, 100, 200], { address: 0x6a0 })!,
      makeSurface([0, 100, 0], [400, 100, 0], [400, 100, 200], { address: 0x6d0 })!,
    ];
    const segments = probe([...upperFloor(), ...lowerFloor(), ...roofA, ...roofB]).segments;
    const a = segments.filter((s) => [0x640, 0x670].includes(s.blockerAddr));
    const b = segments.filter((s) => [0x6a0, 0x6d0].includes(s.blockerAddr));
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    for (const s of a) for (const c of s.columns) expect(c.z).toBeLessThanOrEqual(0);
    for (const s of b) for (const c of s.columns) expect(c.z).toBeGreaterThanOrEqual(0);
  });

  it("stays silent when the drop is open (no roof)", () => {
    const surfaces = [...upperFloor(), ...lowerFloor()];
    expect(probe(surfaces).segments).toEqual([]);
  });

  it("stays silent when the roof clears Mario approaching on the LOWER floor", () => {
    // Same scene but the roof is high enough (200 > 160) that the lower floor
    // is walkable — and the upper rim must still be flagged.
    const roofHigh: Surface[] = [
      makeSurface([0, 200, -200], [400, 200, 200], [0, 200, 200], { address: 0x700 })!,
      makeSurface([0, 200, -200], [400, 200, -200], [400, 200, 200], { address: 0x730 })!,
    ];
    const segments = probe([...upperFloor(), ...lowerFloor(), ...roofHigh]).segments;
    // Rim still blocked (roof at 200 is below the 500 ledge → branch 2), and
    // since Mario FITS in the room (200 > 160) the blocked region starts at
    // the roof, not the room floor.
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.kind).toBe("exposed-ceiling");
      expect(s.yLow).toBeCloseTo(200, 3);
      expect(s.yHigh).toBeGreaterThan(500);
    }
  });
});

describe("findInvisibleWalls: out of bounds (floor cracks)", () => {
  it("flags a narrow floor crack but not the level boundary", () => {
    // Two floor slabs at y=0 with a 4-unit gap between them (x ∈ [0, 4]) —
    // a truncation-style crack Mario's step cannot cross (floor NULL).
    const slabA: Surface[] = [
      makeSurface([-200, 0, -200], [-200, 0, 200], [0, 0, 200], { address: 0x800 })!,
      makeSurface([-200, 0, -200], [0, 0, 200], [0, 0, -200], { address: 0x830 })!,
    ];
    const slabB: Surface[] = [
      makeSurface([4, 0, -200], [4, 0, 200], [200, 0, 200], { address: 0x900 })!,
      makeSurface([4, 0, -200], [200, 0, 200], [200, 0, -200], { address: 0x930 })!,
    ];
    const segments = probe([...slabA, ...slabB]).segments;
    expect(segments.length).toBeGreaterThan(0);
    // EVERY segment must be out-of-bounds on the crack edges (x = 0 or x = 4).
    // Nothing may fire along the outer rim (x = ±200 / z = ±200): a void with
    // no floor further out is the level boundary, which players read as
    // intentional. (Crack segments legitimately extend to the corners, so we
    // assert on x, which cleanly separates crack from rim.)
    for (const s of segments) {
      expect(s.kind).toBe("out-of-bounds");
      expect(s.blockerAddr).toBe(0);
      // The crack column has nothing above it: region runs from the walk
      // floor past all geometry (maxY = 0 here) to the sky cap.
      expect(s.yLow).toBeCloseTo(0, 3);
      expect(s.yHigh).toBeGreaterThan(0);
      for (const x of [s.x0, s.x1]) {
        expect(x).toBeGreaterThanOrEqual(-2);
        expect(x).toBeLessThanOrEqual(6);
      }
    }
  });
});

describe("findInvisibleWalls: a crack behind a fence", () => {
  // Castle Grounds (level 16), beside the moat: the path ends at x = 0, the
  // next floor starts at x = 4, and a fence stands on the path's rim. On the
  // ground the fence's far face pushes Mario right across the crack.
  const slabs = (): Surface[] => [
    makeSurface([-200, 0, -200], [-200, 0, 200], [0, 0, 200], { address: 0x800 })!,
    makeSurface([-200, 0, -200], [0, 0, 200], [0, 0, -200], { address: 0x830 })!,
    makeSurface([4, 0, -200], [4, 0, 200], [200, 0, 200], { address: 0x900 })!,
    makeSurface([4, 0, -200], [200, 0, 200], [200, 0, -200], { address: 0x930 })!,
  ];
  const fence = (top: number): Surface[] => [
    makeSurface([-8, 0, -200], [-8, top, 200], [-8, 0, 200], { address: 0x300 })!,
    makeSurface([-8, 0, -200], [-8, top, -200], [-8, top, 200], { address: 0x330 })!,
  ];

  it("flags the crack from where Mario clears the fence", () => {
    const cracks = probe([...slabs(), ...fence(80)]).segments.filter(
      (s) => s.kind === "out-of-bounds",
    );
    const cols = cracks.flatMap((s) => s.columns).filter((c) => Math.abs(c.z) < 190);
    expect(cols.length).toBeGreaterThan(300);
    for (const c of cols) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.x).toBeLessThanOrEqual(4);
      // His lower push sits 30 up and the game counts a wall 5 taller than it
      // is: the fence's 80 stops mattering above 55.
      expect(c.yLow).toBeGreaterThanOrEqual(55);
      expect(c.yLow).toBeLessThan(57);
      expect(c.yHigh).toBeGreaterThan(80);
    }
  });

  it("stays silent where the crack is really a void", () => {
    const path = slabs().slice(0, 2);
    expect(
      probe([...path, ...fence(80)]).segments.filter((s) => s.kind === "out-of-bounds"),
    ).toEqual([]);
  });
});

describe("findInvisibleWalls: a floor hidden by a lower one", () => {
  // A deck at 300 with its underside at 290, and a ramp whose first vertex is
  // the highest of all: find_floor meets the ramp first, so over x < 1 the
  // deck isn't there for Mario and its underside blocks him.
  const scene = (): Surface[] => [
    makeSurface([-200, 300, -200], [-200, 300, 200], [200, 300, 200], { address: 0x100 })!,
    makeSurface([-200, 300, -200], [200, 300, 200], [200, 300, -200], { address: 0x130 })!,
    makeSurface([-200, 290, -200], [200, 290, 200], [-200, 290, 200], { address: 0x200 })!,
    makeSurface([-200, 290, -200], [200, 290, -200], [200, 290, 200], { address: 0x230 })!,
    makeSurface([-30, 500, -200], [1, -15, 200], [1, -15, -200], { address: 0xf00 })!,
    makeSurface([-30, 500, -200], [-30, 500, 200], [1, -15, 200], { address: 0xf30 })!,
  ];
  const atRamp = (opts = {}) =>
    probe(scene(), opts).segments
      .filter((s) => s.kind === "exposed-ceiling")
      .flatMap((s) => s.columns.map((c) => ({ ...c, by: s.blockerAddr, base: s.yBase })))
      .filter((c) => Math.abs(c.x) <= 3 && Math.abs(c.z) < 190);

  it("flags the edge where the higher floor stops counting", () => {
    const cols = atRamp();
    expect(cols.length).toBeGreaterThan(300);
    for (const c of cols) {
      expect([0x200, 0x230]).toContain(c.by);
      expect(c.base).toBeCloseTo(300, 3); // met from on top of the deck
    }
  });

  it("stays silent when the engine picks the highest floor", () => {
    expect(atRamp({ select: "extreme" })).toEqual([]);
  });
});

describe("mergeSegments", () => {
  it("collapses two identical segments and sums their samples", () => {
    const a = seg({ z0: -200, z1: 200, samples: 3, sourceIndex: 1 });
    const b = seg({ z0: -200, z1: 200, samples: 4, sourceIndex: 2 });
    const out = mergeSegments([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0].samples).toBe(7);
    expect(out[0].z0).toBeCloseTo(-200, 6);
    expect(out[0].z1).toBeCloseTo(200, 6);
  });

  it("merges a duplicate wound in the opposite direction", () => {
    const a = seg({ z0: -200, z1: 0 });
    const b = seg({ z0: 0, z1: -200 }); // same edge, reversed
    expect(mergeSegments([a, b])).toHaveLength(1);
  });

  it("fuses collinear segments that touch, spanning both", () => {
    const a = seg({ z0: -200, z1: 0 });
    const b = seg({ z0: 2, z1: 200 }); // 2-unit gap < tol → one run
    const out = mergeSegments([a, b]);
    expect(out).toHaveLength(1);
    expect(Math.min(out[0].z0, out[0].z1)).toBeCloseTo(-200, 6);
    expect(Math.max(out[0].z0, out[0].z1)).toBeCloseTo(200, 6);
  });

  it("keeps collinear segments separated by a real gap", () => {
    const a = seg({ z0: -200, z1: -100 });
    const b = seg({ z0: 100, z1: 200 }); // 200-unit walkable gap between them
    expect(mergeSegments([a, b])).toHaveLength(2);
  });

  it("keeps parallel segments on different lines apart", () => {
    const a = seg({ x0: 0, z0: -200, x1: 0, z1: 200 });
    const b = seg({ x0: 4, z0: -200, x1: 4, z1: 200 }); // 4 units over
    expect(mergeSegments([a, b])).toHaveLength(2);
  });

  it("never fuses across kinds or blockers", () => {
    const line = { z0: -200, z1: 200 } as const;
    const diffKind = [
      seg({ ...line, kind: "out-of-bounds", blockerAddr: 0 }),
      seg({ ...line, kind: "exposed-ceiling", blockerAddr: 0x10 }),
    ];
    expect(mergeSegments(diffKind)).toHaveLength(2);
    const diffBlocker = [
      seg({ ...line, kind: "exposed-ceiling", blockerAddr: 0x10 }),
      seg({ ...line, kind: "exposed-ceiling", blockerAddr: 0x20 }),
    ];
    expect(mergeSegments(diffBlocker)).toHaveLength(2);
  });

  it("unions the blocked intervals when fusing", () => {
    const a = seg({
      z1: 200, kind: "exposed-ceiling", blockerAddr: 0x10,
      yBase: 10, yLow: 100, yHigh: 300,
    });
    const b = seg({
      z1: 200, kind: "exposed-ceiling", blockerAddr: 0x10,
      yBase: 0, yLow: 50, yHigh: 250,
    });
    const out = mergeSegments([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0].yBase).toBe(0);
    expect(out[0].yLow).toBe(50);
    expect(out[0].yHigh).toBe(300);
  });
});

describe("findInvisibleWalls: full-region vertical extents", () => {
  // An upper floor over the same left-half footprint as the leaked ceiling.
  const upperDeck = (h: number): Surface[] => [
    makeSurface([-200, h, -200], [-200, h, 200], [0, h, 200], { address: 0xa00 })!,
    makeSurface([-200, h, -200], [0, h, 200], [0, h, -200], { address: 0xa30 })!,
  ];

  it("truncates the region at the first floor above the column", () => {
    // Classic sliver (ground + leaked ceiling at 100) plus a floor at 400 over
    // the same columns: from above it, find_floor resolves to that floor, so
    // the blocked region must stop there instead of running to the sky.
    const surfaces = [...ground(), ...leftCeiling(100), ...upperDeck(400)];
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      expect(s.yLow).toBeCloseTo(0, 3);
      expect(s.yHigh).toBeCloseTo(400, 3);
    }
  });

  it("an intangible deck above does NOT cap the region (Mario falls through it)", () => {
    const intangibleDeck = upperDeck(400).map((s) => ({ ...s, type: SURFACE_INTANGIBLE }));
    for (const select of ["first", "extreme"] as const) {
      const segments = probe([...ground(), ...leftCeiling(100), ...intangibleDeck], {
        select,
      }).segments.filter((s) => [0x200, 0x230].includes(s.blockerAddr));
      expect(segments.length).toBeGreaterThan(0);
      for (const s of segments) expect(s.yHigh).toBeGreaterThan(450);
    }
  });

  it("under 'extreme' selection a shadowed floor DOES cap the region", () => {
    // Same scene as the shadowed-floor test below, but on a ROM whose collision
    // patch fixes surface cucking: find_floor scans the whole cell and takes
    // the highest, so the deck at 400 always resolves and the region must stop
    // there. Keeping the vanilla shadow logic on such a ROM sent regions to the
    // sky cap across a whole level — the "huge invisible walls" report.
    const ramp: Surface[] = [
      makeSurface([-30, 500, -200], [1, -15, 200], [1, -15, -200], { address: 0xf00 })!,
      makeSurface([-30, 500, -200], [-30, 500, 200], [1, -15, 200], { address: 0xf30 })!,
    ];
    const surfaces = [...ground(), ...leftCeiling(100), ...upperDeck(400), ...ramp];
    const segments = probe(surfaces, { select: "extreme" }).segments.filter(
      (s) => s.kind === "exposed-ceiling" && [0x200, 0x230].includes(s.blockerAddr),
    );
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) expect(s.yHigh).toBeCloseTo(400, 3);
  });

  it("ignores a sort-shadowed floor above: the region keeps going", () => {
    // Same sliver + deck at 400, plus a steep ramp whose FIRST vertex (y=500)
    // outranks the deck's (400) in the cell sort but whose plane lies near
    // y≈2 over the blocked columns. find_floor is first-hit-wins, so from any
    // height at those columns it returns the ramp — the deck at 400 is
    // shadowed and never resolves (the floor-overlap bug). A step target
    // above 400 therefore STAYS blocked by the leaked ceiling, and the region
    // must run past the deck to the sky cap instead of stopping at 400.
    // (Live case: alcove slab whose top floor is shadowed by a ramp — Mario
    // was walled mid-air hundreds of units above the slab.)
    const ramp: Surface[] = [
      makeSurface([-30, 500, -200], [1, -15, 200], [1, -15, -200], { address: 0xf00 })!,
      makeSurface([-30, 500, -200], [-30, 500, 200], [1, -15, 200], { address: 0xf30 })!,
    ];
    const surfaces = [...ground(), ...leftCeiling(100), ...upperDeck(400), ...ramp];
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling" && [0x200, 0x230].includes(s.blockerAddr),
    );
    expect(segments.length).toBeGreaterThan(0);
    for (const s of segments) {
      // Sky cap, not the shadowed deck plane.
      expect(s.yHigh).toBeGreaterThan(450);
    }
  });

  it("emits two stacked regions for two ceilings in one column", () => {
    // Two-story wall column: ground everywhere; story-1 ceiling at 100 and
    // story-2 floor at 400 over the left half; a roof at 450 over the left
    // half; and an outdoor deck at 400 on the right half so a walkable
    // approach exists at the upper level. The column just left of x=0 has two
    // disjoint blocked ranges — [0, 400] under/above the story-1 ceiling, and
    // [400, sky] above the roof — each owned by its own blocking ceiling, so
    // they must arrive as separate segments and never fuse into one tall quad.
    const roof: Surface[] = [
      makeSurface([-200, 450, -200], [0, 450, 200], [-200, 450, 200], { address: 0xd00 })!,
      makeSurface([-200, 450, -200], [0, 450, -200], [0, 450, 200], { address: 0xd30 })!,
    ];
    const deck: Surface[] = [
      makeSurface([0, 400, -200], [0, 400, 200], [200, 400, 200], { address: 0xe00 })!,
      makeSurface([0, 400, -200], [200, 400, 200], [200, 400, -200], { address: 0xe30 })!,
    ];
    const surfaces = [
      ...ground(),
      ...leftCeiling(100),
      ...upperDeck(400),
      ...roof,
      ...deck,
    ];
    const segments = probe(surfaces).segments.filter(
      (s) => s.kind === "exposed-ceiling",
    );
    const lower = segments.filter((s) => [0x200, 0x230].includes(s.blockerAddr));
    const upper = segments.filter((s) => [0xd00, 0xd30].includes(s.blockerAddr));
    expect(lower.length).toBeGreaterThan(0);
    expect(upper.length).toBeGreaterThan(0);
    for (const s of lower) {
      expect(s.yLow).toBeCloseTo(0, 3);
      expect(s.yHigh).toBeCloseTo(400, 3);
    }
    for (const s of upper) {
      // Roof 450 within 160 of the story-2 floor 400 → pocket blocked too.
      expect(s.yLow).toBeCloseTo(400, 3);
      expect(s.yHigh).toBeGreaterThan(450); // open to the sky cap
    }
  });
});

describe("object collision in the probe", () => {
  const DYN = 1; // SURFACE_FLAG_DYNAMIC
  // A 2000×2000 ground, a leaked ceiling on the west side (level geometry),
  // and on the east side a wall-less plate (an object) hovering at y = 100:
  // too low for Mario to walk under, so stepping under it is blocked.
  const level = (): Surface[] => {
    let a = 0x1000;
    const s = (v1: [number, number, number], v2: [number, number, number], v3: [number, number, number], flags = 0) =>
      makeSurface(v1, v2, v3, { address: (a += 0x30), flags, index: a })!;
    return [
      s([-1000, 0, -1000], [-1000, 0, 1000], [1000, 0, 1000]),
      s([-1000, 0, -1000], [1000, 0, 1000], [1000, 0, -1000]),
      s([-800, 100, -200], [-590, 100, 200], [-800, 100, 200]),
      s([-800, 100, -200], [-590, 100, -200], [-590, 100, 200]),
    ];
  };
  const plate = (x: number): Surface[] => {
    let a = 0xc0000000;
    const s = (v1: [number, number, number], v2: [number, number, number], v3: [number, number, number]) =>
      makeSurface(v1, v2, v3, { address: (a += 0x30) >>> 0, flags: DYN, index: 0x100000 + a })!;
    return [
      // top (floor) at 110, underside (ceiling) at 100: out of step-up reach
      s([x, 110, -100], [x, 110, 100], [x + 200, 110, 100]),
      s([x, 110, -100], [x + 200, 110, 100], [x + 200, 110, -100]),
      s([x, 100, -100], [x + 200, 100, 100], [x, 100, 100]),
      s([x, 100, -100], [x + 200, 100, -100], [x + 200, 100, 100]),
    ];
  };
  const cells = (segs: InvisibleWallSegment[]): string[] =>
    segs
      .flatMap((g) => g.columns.map((c) => `${c.x},${c.z},${c.yLow},${c.yHigh}`))
      .sort();
  const opts = { boundary: 8192, skyCap: 400 };

  it("leaves object surfaces out unless asked", () => {
    const withPlate = [...level(), ...plate(400)];
    expect(cells(findInvisibleWalls(withPlate, opts).segments)).toEqual(
      cells(findInvisibleWalls(level(), opts).segments),
    );
  });

  it("finds walls an object makes", () => {
    const withPlate = [...level(), ...plate(400)];
    const segs = findInvisibleWalls(withPlate, { ...opts, objects: true }).segments;
    const byPlate = segs.filter((g) => g.blockerAddr >= 0xc0000000);
    expect(byPlate.length).toBeGreaterThan(0);
    for (const g of byPlate) {
      expect(g.yLow).toBeCloseTo(0, 3); // Mario doesn't fit: blocked from the ground
      expect(g.yHigh).toBeCloseTo(110, 3); // up to the plate top
    }
  });

  it("a regional run spliced into the level run equals a whole-level run", () => {
    const statics = level();
    const objects = plate(400);
    const whole = findInvisibleWalls([...statics, ...objects], { ...opts, objects: true, merge: false });
    const base = findInvisibleWalls(statics, { ...opts, merge: false });
    // The plate's bbox, grown by the probe's reach; only level geometry near
    // it goes in, as the app sends it.
    const m = probeReach(50);
    const regions = regionsAround(objects, m);
    expect(regions).toEqual([{ minX: 400 - m, maxX: 600 + m, minZ: -100 - m, maxZ: 100 + m }]);
    const near = surfacesNear(statics, regions, m);
    expect(near.length).toBeLessThan(statics.length); // the west leak is left out
    const part = findInvisibleWalls([...near, ...objects], {
      ...opts, objects: true, merge: false, regions,
    });
    const spliced = spliceRegions(base.segments, regions, part.segments);
    expect(cells(spliced)).toEqual(cells(whole.segments));
    // Not vacuous: the level's own leak survives outside, the plate's walls inside.
    expect(spliced.some((g) => g.blockerAddr < 0xc0000000)).toBe(true);
    expect(spliced.some((g) => g.blockerAddr >= 0xc0000000)).toBe(true);
  });

  it("doesn't approach from inside an object's own body", () => {
    // A block sunk into the ground (y -200..200) with a shaft up its middle
    // whose roof is at 100. The ground runs on under it, so the block's
    // inside reads as standable and the shaft roof as a ceiling Mario walks
    // into — but the block's top above and its bottom below enclose that
    // ground: he can't be there.
    let a = 0xc0000000;
    const quad = (x0: number, x1: number, z0: number, z1: number, y: number, up: boolean): Surface[] => {
      const s = (v1: [number, number, number], v2: [number, number, number], v3: [number, number, number]) =>
        makeSurface(v1, v2, v3, { address: (a += 0x30) >>> 0, flags: DYN, index: 0x100000 + a, object: 0xd0000000 })!;
      return up
        ? [s([x0, y, z0], [x0, y, z1], [x1, y, z1]), s([x0, y, z0], [x1, y, z1], [x1, y, z0])]
        : [s([x0, y, z0], [x1, y, z1], [x0, y, z1]), s([x0, y, z0], [x1, y, z0], [x1, y, z1])];
    };
    const block = [
      ...quad(300, 700, -200, 200, 200, true), // top
      ...quad(300, 700, -200, -100, -200, false), // bottom, around the shaft
      ...quad(300, 700, 100, 200, -200, false),
      ...quad(300, 400, -100, 100, -200, false),
      ...quad(600, 700, -100, 100, -200, false),
      ...quad(400, 600, -100, 100, 100, false), // the shaft's roof
    ];
    const roof = new Set(block.slice(-2).map((s) => s.address));
    const run = (cull: boolean) =>
      findInvisibleWalls([...level(), ...block], { ...opts, objects: true, cullInsideSolid: cull })
        .segments.filter((g) => roof.has(g.blockerAddr));
    expect(run(false).length).toBeGreaterThan(0); // what it would report
    expect(run(true)).toEqual([]);
  });

  it("groups objects whose regions meet, and only those", () => {
    const owned = (surfaces: Surface[], owner: number) => surfaces.map((s) => ({ ...s, object: owner }));
    const m = probeReach(50);
    const far = objectGroups([...owned(plate(-900), 1), ...owned(plate(400), 2)], m);
    expect(far.map((g) => g.owners)).toEqual([[1], [2]]);
    const near = objectGroups([...owned(plate(400), 3), ...owned(plate(600 + m), 4)], m);
    expect(near).toHaveLength(1);
    expect(near[0].owners).toEqual([3, 4]);
    expect(near[0].surfaces).toHaveLength(8);
    expect(regionsAround([...owned(plate(400), 3), ...owned(plate(600 + m), 4)], m)).toEqual(
      near.map((g) => g.region),
    );
  });
});
