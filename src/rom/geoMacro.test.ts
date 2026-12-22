import { describe, it, expect } from "vitest";
import { findMacroPresets, readMacroObjects, type MacroPreset } from "./macro";
import { walkGeoLayout } from "./geo";
import { Ram } from "../gfx/ram";
import { buildModelFrom } from "../gfx/level";
import { computedSineTable, rotateZxyAndTranslate } from "../objects/objectCollision";

const be = (words: number[]): Uint8Array => {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  words.forEach((w, i) => dv.setUint32(i * 4, w >>> 0));
  return out;
};

describe("macro objects", () => {
  const presets: MacroPreset[] = [
    { behavior: 0x1300091c, model: 0x74, param: 0 },
    { behavior: 0x13002250, model: 0x89, param: 3 },
  ];

  it("finds the preset table by its yellow-coin start", () => {
    const rom = new Uint8Array(0x8000);
    const dv = new DataView(rom.buffer);
    for (let i = 0; i < 366; i++) {
      dv.setUint32(0x2000 + i * 8, 0x13000000 + i * 0x10);
      dv.setUint16(0x2004 + i * 8, i === 0 ? 0x74 : i & 0xff);
      dv.setUint16(0x2006 + i * 8, i & 0x7f);
    }
    const found = findMacroPresets(rom);
    expect(found?.length).toBe(366);
    expect(found?.[1]).toEqual({ behavior: 0x13000010, model: 1, param: 1 });
  });

  it("reads entries until the end marker, applying the preset param", () => {
    const list = new Uint8Array(32);
    const dv = new DataView(list.buffer);
    // ! box (preset 1) facing 90 degrees (byte angle 0x40, stored halved).
    dv.setUint16(0, (0x20 << 9) | (1 + 31));
    dv.setInt16(2, -100);
    dv.setInt16(4, 200);
    dv.setInt16(6, 300);
    dv.setUint16(8, 0x0007);
    dv.setUint16(10, 0x001e); // MACRO_OBJECT_END
    const objs = readMacroObjects(list, 0, presets, 2)!;
    expect(objs).toHaveLength(1);
    expect(objs[0]).toMatchObject({
      area: 2,
      acts: 0x1f,
      model: 0x89,
      behavior: 0x13002250,
      pos: { x: -100, y: 200, z: 300 },
      behParams: 0x030000, // the preset's param replaces the low byte
      yaw: 90,
    });
  });

  it("rejects an unknown preset", () => {
    const list = new Uint8Array(12);
    new DataView(list.buffer).setUint16(0, 50 + 31);
    expect(readMacroObjects(list, 0, presets, 1)).toBeNull();
  });
});

describe("geo layout walk", () => {
  // Segment 0x0E at RAM 0x1000: a layout that calls a sub-layout.
  const ram = new Uint8Array(0x2000);
  const segs = new Array<number>(32).fill(0x2000);
  segs[0x0e] = 0x1000;
  const main = be([
    0x08000000, 0x00a00078, 0x00a00078, // screen area
    0x04000000, // open
    0x19000003, 0x802763d4, // background: skybox 3
    0x0a01002d, 0x00644e20, 0x8029aa3c, // frustum 45, 100..20000, func
    0x15010000, 0x07001000, // display list, layer 1
    0x00000000, 0x0e000100, // branch and link to the sub-layout
    0x11810000, 0x00000000, 0x07002000, // translation with a list, layer 1
    0x05000000, // close
    0x01000000, // end
  ]);
  const sub = be([0x15040000, 0x07003000, 0x03000000]);
  ram.set(main, 0x1000);
  ram.set(sub, 0x1100);

  it("collects display lists, background and frustum, through calls", () => {
    const g = walkGeoLayout(new Ram(ram), segs, 0x0e000000);
    expect(g.error).toBeNull();
    expect(g.displayLists).toEqual([
      { addr: 0x07001000, layer: 1 },
      { addr: 0x07003000, layer: 4 },
      { addr: 0x07002000, layer: 1 },
    ]);
    expect(g.background).toEqual({ background: 3, func: 0x802763d4 });
    expect(g.perspective).toEqual({ fov: 45, near: 100, far: 20000 });
  });

  it("stops on an unknown command", () => {
    const bad = ram.slice();
    bad[0x1000] = 0x7f;
    expect(walkGeoLayout(new Ram(bad), segs, 0x0e000000).error).toMatch(/unknown geo command 7f/);
  });
});

describe("placed models", () => {
  it("turns, moves and scales a placed list", () => {
    // One untextured triangle at RAM 0x100 (vertices at 0x200).
    const ram = new Uint8Array(0x400);
    ram.set(be([0x04200030, 0x80000200, 0xbf000000, 0x00000a14, 0xb8000000, 0]), 0x100);
    const vtx = new DataView(ram.buffer, 0x200);
    const put = (i: number, x: number, y: number, z: number): void => {
      vtx.setInt16(i * 16, x);
      vtx.setInt16(i * 16 + 2, y);
      vtx.setInt16(i * 16 + 4, z);
    };
    put(0, 10, 0, 0);
    put(1, 0, 10, 0);
    put(2, 0, 0, 10);
    const segs = new Array<number>(32).fill(0);
    const model = buildModelFrom(new Ram(ram), segs, {
      displayLists: [
        { addr: 0x80000100, layer: 1, place: { matrix: rotateZxyAndTranslate([100, 0, 0], [0, 0x4000, 0], computedSineTable()), div: 2 } },
      ],
      background: null,
      perspective: null,
    })!;
    const p = model.batches[0].positions.map((v) => Math.round(v * 1000) / 1000);
    // +X turns to -Z about +Y; then +100 on x, all halved.
    expect(p.slice(0, 3)).toEqual([50, 0, -5]);
    expect(p.slice(6, 9)).toEqual([55, 0, 0]);
  });
});
