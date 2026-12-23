import { describe, expect, it } from "vitest";
import type { ObjectRecord, ObjectsMessage } from "../net/protocol";
import { dangerAlert, dangersNear } from "./enemies";

const BASE = 0x219e00;
const SNUFIT = 0x130051e0;
const KUROMAME = 0x1300518c;
const obj = (bhv: number, x: number, y = 0, interact = 0): ObjectRecord =>
  [0, (0x80000000 | (BASE + (bhv & 0xffffff))) >>> 0, x, y, 0, 0, 0, interact, 0];
const near = (...objects: ObjectRecord[]): string[] => {
  const msg: ObjectsMessage = { type: "objects", course: 1, act: 1, behaviorBase: BASE, objects };
  return dangersNear(msg, { x: 0, y: 0, z: 0 });
};

describe("dangersNear", () => {
  it("knows the enemies, nearest first, each kind once", () => {
    expect(near(obj(KUROMAME, 700), obj(SNUFIT, -300), obj(SNUFIT, 500))).toEqual(["Snufit", "Kuromame"]);
  });
  it("leaves out what is too far off, above and below too", () => {
    expect(near(obj(SNUFIT, 900), obj(KUROMAME, 0, -2000))).toEqual([]);
  });
  it("tells a hack's own enemy by what touching it does", () => {
    expect(near(obj(0x13007000, 200, 0, 0x8))).toEqual(["Something that hurts Mario"]);
    expect(near(obj(0x13007000, 200, 0, 0x40000))).toEqual(["Fire"]);
    // Not in the behaviour segment at all.
    expect(near([0, 0x80400000, 200, 0, 0, 0, 0, 0x8000, 0])).toEqual(["Something that hurts Mario"]);
  });
  it("isn't afraid of coins, stars, doors, signs, poles or chests", () => {
    for (const i of [0, 0x2, 0x4, 0x10, 0x20, 0x40, 0x200, 0x800, 0x1000, 0x2000, 0x4000, 0x10000, 0x80000, 0x800000]) {
      expect(near(obj(0x13007000, 50, 0, i))).toEqual([]);
    }
    expect(near(obj(0x130044b8, 50, 0, 0x20000000))).toEqual([]);
  });
});

describe("dangerAlert", () => {
  it("reads as a sentence", () => {
    expect(dangerAlert([])).toBe("");
    expect(dangerAlert(["Snufit"])).toBe("Snufit nearby.");
    expect(dangerAlert(["Snufit", "Fire"])).toBe("Snufit and fire nearby.");
    expect(dangerAlert(["Snufit", "Fire Piranha Plant", "Amp"])).toBe("Snufit, Fire Piranha Plant and Amp nearby.");
    expect(dangerAlert(["Snufit", "Amp", "Goomba", "Boo"])).toBe("Snufit, Amp and more nearby.");
  });
});
