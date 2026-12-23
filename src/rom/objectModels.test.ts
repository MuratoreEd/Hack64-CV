import { describe, expect, it } from "vitest";
import { STILL_CAMERA } from "../gfx/frame/frame";
import { invertRigid, multiply } from "../gfx/frame/matrix";
import { Ram } from "../gfx/ram";
import { readBehaviorLook } from "./behavior";
import { walkGeoLayout } from "./geo";
import { OBJECT_SCRATCH, placeObjects, type FloorFinder, type PlacedObject } from "./objectModels";

const GEO = 0x80001000;
const DL = 0x80002000;
const SCRATCH = 0x4000;

/** 32-bit words as bytes. */
function words(w: number[], size = w.length * 4): Uint8Array {
  const b = new Uint8Array(size);
  const v = new DataView(b.buffer);
  w.forEach((x, i) => v.setUint32(i * 4, x >>> 0));
  return b;
}

function setup(geo: number[], script: number[] = [], behavior = 0x13000000) {
  const bytes = new Uint8Array(SCRATCH + OBJECT_SCRATCH);
  bytes.set(words(geo), GEO & 0xffffff);
  const seg13 = new Uint8Array(0x6000);
  seg13.set(words([0x00040000, ...script, 0x08000000, 0x09000000]), behavior & 0xffff);
  const ram = new Ram(bytes);
  const segs = new Array<number>(32).fill(bytes.length);
  segs[0] = 0;
  const every = new Map<number, { geo?: number; dl?: number; layer?: number }>();
  for (const id of [1, 0x74, 0xc0]) every.set(id, { geo: GEO });
  const run = (o: Partial<PlacedObject>, findFloor: FloorFinder | null = null) => {
    const r = placeObjects(
      [{ model: 1, behavior, behParams: 0, pos: { x: 0, y: 0, z: 0 }, angle: [0, 0, 0], ...o }],
      {
        ram, segs, findFloor, scratch: 0x80000000 + SCRATCH,
        models: every as never,
        segment: (s) => (s === 0x13 ? seg13 : undefined),
      },
      STILL_CAMERA,
    );
    const back = invertRigid(STILL_CAMERA);
    return { ...r, at: r.pieces.map((p) => [...multiply(p.eye!, back)].slice(12, 15).map((v) => Math.round(v) + 0)) };
  };
  return { ram, segs, seg13, run };
}

const ONE_LIST = [0x15010000, DL, 0x01000000];

describe("objects placed by a ROM", () => {
  it("draws a model where it is placed, marked as an object", () => {
    const r = setup(ONE_LIST).run({ pos: { x: 100, y: 200, z: 300 } });
    expect(r.count).toBe(1);
    expect(r.pieces[0]).toMatchObject({ addr: DL, layer: 1, object: true });
    expect(r.at).toEqual([[100, 200, 300]]);
  });

  it("has nothing for an unknown model or a hidden object", () => {
    expect(setup(ONE_LIST).run({ model: 9 }).count).toBe(0);
    expect(setup(ONE_LIST, [0x35000000]).run({}).count).toBe(0);
  });

  it("drops to the floor only when the script says so", () => {
    const floor: FloorFinder = (_x, y) => (y >= 50 ? 50 : null);
    expect(setup(ONE_LIST, [0x1e000000]).run({ pos: { x: 0, y: 100, z: 0 } }, floor).at).toEqual([[0, 50, 0]]);
    expect(setup(ONE_LIST).run({ pos: { x: 0, y: 100, z: 0 } }, floor).at).toEqual([[0, 100, 0]]);
  });

  it("puts out a coin ring without the coins already collected", () => {
    const o = { model: 0, behavior: 0x130008ec, behParams: 0x00020100 };
    const r = setup(ONE_LIST, [], 0x130008ec).run(o, () => 10);
    expect(r.count).toBe(7);
    for (const [x, y, z] of r.at) {
      expect(y).toBe(10);
      expect(Math.abs(Math.hypot(x, z) - 300)).toBeLessThan(2);
    }
    // No floor under them: no coins.
    expect(setup(ONE_LIST, [], 0x130008ec).run(o, () => null).count).toBe(0);
  });

  it("puts out three goombas around their spawner", () => {
    const r = setup(ONE_LIST, [], 0x13004770).run({ model: 0, behavior: 0x13004770 });
    expect(r.count).toBe(3);
    for (const [x, , z] of r.at) expect(Math.abs(Math.hypot(x, z) - 500)).toBeLessThan(2);
  });
});

describe("a model's graph nodes", () => {
  it("keeps the parent of a node whose parent was opened twice", () => {
    // Doors do this: a list, OPEN, OPEN, a child, CLOSE, a second child.
    const { ram, segs } = setup([
      0x15010000, DL, 0x04000000, 0x04000000, 0x15010000, DL + 8, 0x05000000,
      0x15010000, DL + 16, 0x05000000, 0x01000000,
    ]);
    const { nodes } = walkGeoLayout(ram, segs, GEO);
    expect(nodes.map((n) => n.dl)).toEqual([DL, DL + 8, DL + 16]);
    expect(nodes[0].parent).toBeNull();
    expect(nodes[1].parent).toBe(nodes[0]);
    expect(nodes[2].parent).toBe(nodes[0]);
  });
});

describe("readBehaviorLook", () => {
  it("reads billboard, scale and hiding, up to the loop", () => {
    const seg = words([0x00040000, 0x21000000, 0x32000096, 0x08000000, 0x35000000, 0x09000000]);
    const look = readBehaviorLook(0x13000000, (s) => (s === 0x13 ? seg : undefined));
    expect(look).toMatchObject({ billboard: true, hidden: false, dropToFloor: false });
    expect(look!.scale).toBeCloseTo(1.5);
  });
});
