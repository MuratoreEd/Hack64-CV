import { describe, expect, it } from "vitest";
import { floorHazard, judgeLanding, spotInSight } from "./landing";
import { makeSurface } from "./geometry";
import { SpatialPartition } from "./partition";
import { SurfaceKind, type Surface, type Vec3s } from "./surface";

const quad = (a: Vec3s, b: Vec3s, c: Vec3s, d: Vec3s, type = 0, flags = 0): Surface[] =>
  [makeSurface(a, b, c, { type, flags })!, makeSurface(a, c, d, { type, flags })!];
/** A level floor over [x0, x1] by -500..500. */
const floor = (x0: number, x1: number, y: number, type = 0, y1 = y, flags = 0): Surface[] =>
  quad([x0, y, 500], [x1, y1, 500], [x1, y1, -500], [x0, y, -500], type, flags);
const ceiling = (x0: number, x1: number, y: number): Surface[] =>
  quad([x0, y, -500], [x1, y, -500], [x1, y, 500], [x0, y, 500]);
/** Facing -x. */
const wall = (x: number, y0: number, y1: number): Surface[] =>
  quad([x, y0, -500], [x, y0, 500], [x, y1, 500], [x, y1, -500]);
const judge = (s: Surface[], x: number, y = 100, scale = 1, slide = false) =>
  judgeLanding(new SpatialPartition(s, { edgeMargin: 1 / scale }), scale, { x, y, z: 10 }, slide);

describe("judgeLanding", () => {
  it("takes plain ground, on the floor itself", () => {
    expect(judge(floor(-500, 500, 0), 20)).toEqual({ verdict: "safe", pos: { x: 20, y: 0, z: 10 }, reasons: [], note: "" });
  });

  it("works in the world's units on a scaled hack", () => {
    const r = judge(floor(-500, 500, 100), 1000, 500, 4);
    expect(r).toMatchObject({ verdict: "safe", pos: { x: 1000, y: 400, z: 10 } });
    // 100 collision units of room are 400 of Mario's.
    expect(judge([...floor(-500, 500, 0), ...ceiling(-500, 500, 100)], 0, 10, 4).verdict).toBe("safe");
    expect(judge([...floor(-500, 500, 0), ...ceiling(-500, 500, 100)], 0, 10, 1).verdict).toBe("risky");
  });

  it.each([[0x01, "lava"], [0x0a, "death plane"], [0x38, "death plane"], [0x23, "instant quicksand"], [0x22, "deep quicksand"], [0x26, "quicksand"], [0xd3, "warp"]])(
    "warns of floor type %i", (type, word) => {
      const r = judge(floor(-500, 500, 0, type), 0);
      expect(r.verdict).toBe("risky");
      expect(r.reasons.join()).toContain(word);
      expect(r.pos).not.toBeNull();
    });

  it("knows harmless types", () => {
    for (const t of [0, 0x15, 0x29, 0x30, 0x65, 0x0d, 0xd2, 0x100]) expect(floorHazard(t)).toBeNull();
  });

  it("finds the death plane under a hole", () => {
    const r = judge([...floor(-500, 0, 0), ...floor(-500, 500, -3000, 0x0a)], 200);
    expect(r.pos?.y).toBe(-3000);
    expect(r.reasons.join()).toContain("death plane");
  });

  it("refuses where there is no floor", () => {
    expect(judge(floor(-500, 0, 0), 200)).toMatchObject({ verdict: "impossible", pos: null });
    expect(judge(floor(-500, 500, 0), 9000)).toMatchObject({ verdict: "impossible", pos: null });
  });

  it("goes by the floor's own grip", () => {
    const slope = (type: number, rise: number) => judge(floor(-500, 500, 0, type, rise), 0, 600).verdict;
    expect(slope(0, 500)).toBe("safe"); // 27 degrees
    expect(slope(0x14, 500)).toBe("risky");
    expect(slope(0, 900)).toBe("risky"); // 42
    expect(slope(0x15, 900)).toBe("safe");
    expect(slope(0x13, 100)).toBe("safe"); // 6
    expect(judge(floor(-500, 500, 0, 0, 100), 0, 600, 1, true).verdict).toBe("risky"); // a slide
  });

  it("puts him clear of a wall, and judges the floor he is pushed onto", () => {
    expect(judge([...floor(-500, 500, 0), ...wall(100, 0, 400)], 90).pos?.x).toBeCloseTo(50);
    const r = judge([...floor(60, 500, 0), ...floor(-500, 500, -3000, 0x0a), ...wall(100, 0, 400)], 90);
    expect(r.reasons.join()).toContain("death plane");
  });

  it("says so when it is an object he lands on", () => {
    expect(judge(floor(-500, 500, 0, 0, 0, 1), 0)).toMatchObject({ verdict: "safe", note: expect.stringContaining("may move") });
  });
});

describe("spotInSight", () => {
  const room = [...floor(-500, 500, 0), ...ceiling(-500, 500, 300), ...wall(400, 0, 300)];
  const down = { x: 0, y: -1, z: 0 };
  it("looks through the back of a ceiling to the floor", () => {
    expect(spotInSight(room, 1, { x: 5, y: 900, z: 5 }, down)).toEqual({ x: 5, y: 0, z: 5 });
  });
  it("stops at what faces it, right in front of a wall", () => {
    const p = spotInSight(room, 4, { x: 0, y: 100, z: 5 }, { x: 1, y: 0, z: 0 })!;
    expect(p.x).toBeCloseTo(1600 - 50);
    expect(spotInSight(room, 1, { x: 0, y: 100, z: 5 }, { x: 1, y: 0, z: 0 }, (k) => k !== SurfaceKind.Wall)).toBeNull();
  });
  it("sees nothing where there is nothing", () => {
    expect(spotInSight(room, 1, { x: 900, y: 900, z: 5 }, down)).toBeNull();
  });
  it("ignores camera walls", () => {
    expect(spotInSight(floor(-500, 500, 0, 0x72), 1, { x: 0, y: 9, z: 0 }, down)).toBeNull();
  });
});
