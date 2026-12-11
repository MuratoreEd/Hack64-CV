import { describe, expect, it } from "vitest";
import {
  OBJECT_SURFACE_BASE,
  OBJECT_SURFACE_STRIDE,
  applyScale,
  buildObjectSurfaces,
  computedSineTable,
  loadObjectCollision,
  objectSurfacesKey,
  readSineTable,
  rotateZxyAndTranslate,
  US_SINE_TABLE,
  type ObjectPose,
} from "./objectCollision";
import { loadAreaTerrain } from "../rom/terrain";
import { parseSurfacePool, SurfaceKind } from "../collision/surface";
import { SURFACE_FLAG_DYNAMIC } from "../collision/constants";

const sine = computedSineTable();

/** Collision data as an object's behaviour points at it: vertices, surface
 * blocks, 0x41 (and the 0x42 a level's data would also have). */
function collision(verts: number[][], tris: number[][], type = 0): Uint8Array {
  const words = [0x40, verts.length, ...verts.flat(), type, tris.length, ...tris.flat(), 0x41, 0x42];
  const bytes = new Uint8Array(words.length * 2);
  words.forEach((w, i) => {
    bytes[i * 2] = (w >> 8) & 0xff;
    bytes[i * 2 + 1] = w & 0xff;
  });
  return bytes;
}

// A 200x200 box top (floor) and one side (wall), in object space.
const BOX = collision(
  [
    [-100, 100, -100],
    [100, 100, -100],
    [100, 100, 100],
    [-100, 100, 100],
    [-100, 0, 100],
    [100, 0, 100],
  ],
  [
    [0, 2, 1],
    [0, 3, 2],
    [3, 4, 5],
    [3, 5, 2],
  ],
);

const IDENTITY: ObjectPose = { pos: [0, 0, 0], angle: [0, 0, 0], scale: [1, 1, 1] };

function load(pose: ObjectPose, shift = 0) {
  const { rows, error } = loadObjectCollision({ owner: 0x80345678, bytes: BOX, at: 0, pose }, sine, shift);
  expect(error).toBeNull();
  return rows;
}

describe("object collision", () => {
  it("at the identity pose builds exactly what the level loader builds", () => {
    const level = loadAreaTerrain(BOX, 0, null, null);
    const statics = parseSurfacePool(level.pool, level.count);
    const objects = buildObjectSurfaces([{ owner: 0x80345678, bytes: BOX, at: 0, pose: IDENTITY }], sine).surfaces;
    expect(objects).toHaveLength(statics.length);
    objects.forEach((o, i) => {
      const s = statics[i];
      expect(o.vertices).toEqual(s.vertices);
      expect(o.normal).toEqual(s.normal);
      expect(o.originOffset).toBe(s.originOffset);
      expect(o.kind).toBe(s.kind);
      expect(o.flags).toBe(s.flags | SURFACE_FLAG_DYNAMIC);
      expect(o.object).toBe(0x80345678);
      expect(o.address).toBe(OBJECT_SURFACE_BASE + i * 0x30);
    });
    expect(objects.map((o) => o.kind)).toEqual([
      SurfaceKind.Floor, SurfaceKind.Floor, SurfaceKind.Wall, SurfaceKind.Wall,
    ]);
  });

  it("rotates by yaw the way the engine does (+x turns toward -z)", () => {
    const m = rotateZxyAndTranslate([0, 0, 0], [0, 0x4000, 0], sine);
    // Row vector times matrix: (100, 0, 0) -> (100*m00, 100*m01, 100*m02).
    expect(Math.round(100 * m[0])).toBe(0);
    expect(Math.round(100 * m[2])).toBe(-100);
    const rows = load({ pos: [0, 0, 0], angle: [0, 0x4000, 0], scale: [1, 1, 1] });
    // The wall faced +z (vertices at z = 100); a quarter turn puts it at x = 100.
    const wall = rows[2];
    const xs = [wall[6], wall[9], wall[12]];
    expect(xs.every((x) => x === 100 || x === 99)).toBe(true);
  });

  it("translates, then truncates each vertex toward zero", () => {
    const rows = load({ pos: [1000.9, -50.7, -2000.9], angle: [0, 0, 0], scale: [1, 1, 1] });
    // Floor vertex (-100, 100, -100) + pos = (900.9, 49.3, -2100.9) -> (900, 49, -2100).
    expect(rows[0].slice(6, 9)).toEqual([900, 49, -2100]);
  });

  it("applies the object's scale per matrix row", () => {
    const rows = load({ pos: [0, 0, 0], angle: [0, 0, 0], scale: [2, 0.5, 3] });
    expect(rows[0].slice(6, 9)).toEqual([-200, 50, -300]);
    expect(applyScale(rotateZxyAndTranslate([7, 8, 9], [0, 0, 0], sine), [2, 2, 2]).slice(12, 15)).toEqual([7, 8, 9]);
  });

  it("uses the game's own matrix when the object has one", () => {
    const matrix = rotateZxyAndTranslate([500, 0, 0], [0, 0, 0], sine);
    // pos/angle disagree with the matrix: the matrix wins, as in the game.
    const rows = load({ pos: [0, 0, 0], angle: [0, 0x2000, 0], scale: [1, 1, 1], matrix });
    expect(rows[0].slice(6, 9)).toEqual([400, 100, -100]);
  });

  it("shifts vertices like read_surface_data on an extended-boundaries engine", () => {
    const rows = load({ pos: [-401, 0, 0], angle: [0, 0, 0], scale: [1, 1, 1] }, 2);
    // x = -501 >> 2 = -126 (floor), y = 100 >> 2 = 25.
    expect(rows[0].slice(6, 8)).toEqual([-126, 25]);
  });

  it("stops at 0x41 and reports data that runs out", () => {
    const cut = BOX.subarray(0, BOX.length - 10);
    const r = loadObjectCollision({ owner: 1, bytes: cut, at: 0, pose: IDENTITY }, sine);
    expect(r.error).toMatch(/ran off/);
    expect(r.rows.length).toBeLessThan(4);
  });

  it("keys on geometry and owner", () => {
    const at = (x: number, owner = 1) =>
      objectSurfacesKey(buildObjectSurfaces([{ owner, bytes: BOX, at: 0, pose: { ...IDENTITY, pos: [x, 0, 0] } }], sine).surfaces);
    expect(at(0)).toBe(at(0));
    expect(at(0)).not.toBe(at(10));
    expect(at(0, 1)).not.toBe(at(0, 2));
  });

  it("numbers each object's surfaces in its slot's own block", () => {
    const box = (owner: number, slot: number, x: number) => ({ owner, slot, bytes: BOX, at: 0, pose: { ...IDENTITY, pos: [x, 0, 0] } });
    const both = buildObjectSurfaces([box(1, 3, 0), box(2, 7, 500)], sine).surfaces;
    const alone = buildObjectSurfaces([box(2, 7, 900)], sine).surfaces;
    const second = both.filter((s) => s.object === 2);
    // The same object keeps its addresses whatever else is loaded or where it is.
    expect(alone.map((s) => s.address)).toEqual(second.map((s) => s.address));
    expect(alone.map((s) => s.index)).toEqual(second.map((s) => s.index));
    expect(second[0].address).toBe(OBJECT_SURFACE_BASE + 7 * OBJECT_SURFACE_STRIDE * 0x30);
    expect(new Set(both.map((s) => s.address)).size).toBe(both.length);
  });

  it("reads the sine table out of RAM, and rejects what isn't one", () => {
    const ram = new Uint8Array(0x400000);
    const view = new DataView(ram.buffer);
    const at = US_SINE_TABLE & 0x1fffffff;
    for (let i = 0; i < 0x1400; i++) view.setFloat32(at + i * 4, sine[i]);
    expect(readSineTable(ram)).toEqual(sine);
    view.setFloat32(at + 0x400 * 4, 0.5);
    expect(readSineTable(ram)).toBeNull();
  });
});
