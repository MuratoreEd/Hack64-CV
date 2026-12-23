import { describe, it, expect } from "vitest";
import { decompress, normalizeRom, romHeaderName } from "./romImage";
import { listRomLevels, loadRomLevel, segmentBytes } from "./levelScript";
import { findSpecialPresets, loadAreaTerrain } from "./terrain";
import { detectCollisionScale } from "./scale";
import { courseOfLevel, findSegment2, romEntrySpawn, staticPieces, type RomAreaLoad, type RomInfo } from "./romSession";
import { Ram } from "../gfx/ram";
import type { ScriptObject } from "../objects/levelScript";
import { parseSurfacePool, SurfaceKind } from "../collision/surface";
import { makeSurface } from "../collision/geometry";
import type { Vec3s } from "../collision/surface";

// --- helpers -------------------------------------------------------------------

class Writer {
  bytes: number[] = [];
  u8(...v: number[]): this {
    for (const b of v) this.bytes.push(b & 0xff);
    return this;
  }
  u16(...v: number[]): this {
    for (const x of v) this.u8(x >> 8, x);
    return this;
  }
  u32(...v: number[]): this {
    for (const x of v) this.u8(x >>> 24, x >>> 16, x >>> 8, x);
    return this;
  }
  at(o: number): this {
    while (this.bytes.length < o) this.bytes.push(0);
    return this;
  }
  get length(): number {
    return this.bytes.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** Collision data: one vertex block, one surface block of `type`. */
function collision(verts: Vec3s[], tris: number[][], type = 0, extra: number[] = []): Writer {
  const w = new Writer().u16(0x40, verts.length);
  for (const v of verts) w.u16(...v);
  w.u16(type, tris.length);
  for (const t of tris) w.u16(...t);
  return w.u16(...extra, 0x41, 0x42);
}

// --- romImage -------------------------------------------------------------------

describe("normalizeRom", () => {
  const z64 = new Writer().u32(0x80371240, 0x0000000f).at(0x20).u8(..."MY HACK  ".split("").map((c) => c.charCodeAt(0))).at(0x1000).done();
  it("passes big-endian through and fixes both swapped orders", () => {
    expect(normalizeRom(z64)).toBe(z64);
    const v64 = z64.slice();
    for (let i = 0; i < v64.length; i += 2) [v64[i], v64[i + 1]] = [v64[i + 1], v64[i]];
    expect(normalizeRom(v64)).toEqual(z64);
    const n64 = z64.slice();
    for (let i = 0; i < n64.length; i += 4) n64.subarray(i, i + 4).reverse();
    expect(normalizeRom(n64)).toEqual(z64);
    expect(romHeaderName(z64)).toBe("MY HACK");
  });
  it("rejects what isn't a ROM", () => {
    expect(normalizeRom(new Uint8Array(0x2000))).toBeNull();
  });
});

describe("decompress", () => {
  it("unpacks MIO0 literals and back-references", () => {
    // "ABCABCABC!": 3 literals, one ref (dist 3, len 6), one literal.
    // layout bits: 1 1 1 0 1 -> 0xE8000000
    const data = new Writer()
      .u8(..."MIO0".split("").map((c) => c.charCodeAt(0)))
      .u32(10, 0x14, 0x16)
      .u32(0xe8000000)
      .u16(((6 - 3) << 12) | (3 - 1))
      .u8(0x41, 0x42, 0x43, 0x21)
      .done();
    expect(new TextDecoder().decode(decompress(data)!)).toBe("ABCABCABC!");
  });
  it("unpacks Yay0, long runs included", () => {
    // "AB" + 30 copies of the 2-byte back-reference = "AB" * 16; then "!".
    // Long count: n = 0 -> length = next chunk byte + 0x12 (0x12 + 12 = 30).
    const data = new Writer()
      .u8(..."Yay0".split("").map((c) => c.charCodeAt(0)))
      .u32(33, 0x14, 0x16)
      .u32(0xd0000000) // 1 1 0 1
      .u16(0x0001) // n 0, dist 2
      .u8(0x41, 0x42, 12, 0x21)
      .done();
    expect(new TextDecoder().decode(decompress(data)!)).toBe("AB".repeat(16) + "!");
  });
  it("returns null on corrupt data instead of reading out of bounds", () => {
    const data = new Writer().u8(..."MIO0".split("").map((c) => c.charCodeAt(0))).u32(100, 0x14, 0x16).u32(0).done();
    expect(decompress(data)).toBeNull();
  });
});

// --- terrain -------------------------------------------------------------------

describe("loadAreaTerrain", () => {
  const verts: Vec3s[] = [
    [-100, 0, -100], [100, 0, -100], [100, 0, 100], // floor-ish (wound up)
    [0, 0, 0], [0, 300, 0], [0, 0, 300], // a wall in the x = 0 plane
  ];
  it("builds the same surfaces the game's read_surface_data does", () => {
    const data = collision(verts, [[0, 2, 1], [3, 4, 5]]).done();
    const t = loadAreaTerrain(data, 0, null, null);
    expect(t.error).toBeNull();
    const [floor, wall] = parseSurfacePool(t.pool, t.count);
    const want = makeSurface(verts[0], verts[2], verts[1])!;
    expect(floor.kind).toBe(SurfaceKind.Floor);
    expect(floor.vertices).toEqual(want.vertices);
    expect(floor.normal.y).toBeCloseTo(1, 6);
    expect(floor.lowerY).toBe(-5);
    expect(floor.upperY).toBe(5);
    expect(wall.kind).toBe(SurfaceKind.Wall);
    expect(wall.xProjection).toBe(true); // normal along x
  });
  it("drops degenerate triangles and reads force values", () => {
    const data = collision(verts, [[0, 0, 1, 7], [0, 2, 1, 9]], 0x0e).done();
    const t = loadAreaTerrain(data, 0, null, null);
    expect(t.count).toBe(1);
    expect(parseSurfacePool(t.pool, 1)[0].force).toBe(9);
  });
  it("applies an extended-boundaries shift as floor division", () => {
    const data = collision([[-7, 0, -400], [400, 0, -400], [400, 0, 400]], [[0, 2, 1]]).done();
    const [s] = parseSurfacePool(loadAreaTerrain(data, 0, null, null, 2).pool, 1);
    expect(s.vertices[0]).toEqual([-2, 0, -100]); // -7 >> 2 = -2, not -1
  });
  it("reads special objects by their preset's type, and water boxes", () => {
    const w = new Writer().u16(0x40, 3, ...verts[0], ...verts[1], ...verts[2], 0, 1, 0, 2, 1);
    w.u16(0x43, 2, 0x79, 10, 20, 30, 0x88, 1, 2, 3, 64, 5); // a tree, then type 2
    w.u16(0x44, 1, 0, -500, 500, -600, 600, -81, 0x42);
    const t = loadAreaTerrain(w.done(), 0, null, new Map([[0x79, 0], [0x88, 2]]));
    expect(t.error).toBeNull();
    expect(t.specials).toEqual([
      { preset: 0x79, pos: { x: 10, y: 20, z: 30 }, extra: [] },
      { preset: 0x88, pos: { x: 1, y: 2, z: 3 }, extra: [64, 5] },
    ]);
    expect(t.environment).toEqual([{ id: 0, x0: -500, x1: 500, z0: -600, z1: 600, y: -81 }]);
  });
  it("keeps what loaded when the data goes bad", () => {
    const w = collision(verts, [[0, 2, 1]]);
    w.bytes.splice(w.bytes.length - 4); // drop CONTINUE/END: runs off the end
    const t = loadAreaTerrain(w.done(), 0, null, null);
    expect(t.count).toBe(1);
    expect(t.error).toMatch(/ran off/);
  });
});

describe("findSpecialPresets", () => {
  it("finds the table by its counting run of ids", () => {
    const w = new Writer().at(0x2000);
    for (let i = 0; i < 40; i++) w.u8(i, i % 5, 0, 0).u32(i % 3 ? 0x13001000 + i * 4 : 0);
    w.u8(0xff, 0, 0, 0).u32(0);
    const t = findSpecialPresets(w.at(0x3000).done())!;
    expect(t.get(7)).toBe(2);
    expect(t.get(0xff)).toBe(0);
  });
});

describe("detectCollisionScale", () => {
  it("reads the vertex shift out of read_surface_data", () => {
    const sra = (r: number, k: number): number => ((r << 16) | (r << 11) | (k << 6) | 3) >>> 0;
    const w = new Writer().at(0xf5580 + 0xa4a8);
    for (const r of [16, 17, 18, 19, 20, 21, 22, 23, 13]) w.u32(sra(r, 2));
    expect(detectCollisionScale(w.at(0x110000).done())).toEqual({ shift: 2, scale: 4, at: 0x80382ca8 });
    expect(detectCollisionScale(new Uint8Array(0x110000)).scale).toBe(1);
  });
});

describe("findSegment2", () => {
  it("reads the text segment's ROM range out of setup_game_memory", () => {
    // Treasure World's call (RAM 0x80248ac0): 0x800000-0x81bb64, the low
    // half of the end sign-extended by addiu.
    const w = new Writer().at(0x1000 + 0x2ac0);
    w.u32(0x3c050080, 0x3c060082, 0x24c6bb64, 0x24a50000, 0x0c09e1f6, 0x24040002);
    expect(findSegment2(w.at(0x820000).done())).toEqual({ start: 0x800000, end: 0x81bb64 });
    // No such call: the US address.
    expect(findSegment2(new Uint8Array(0x200000)).start).toBe(0x108a40);
  });
});

// --- level script -----------------------------------------------------------------

/** A miniature ROM: main scripts at the US address with a level table, and
 * one level (9) whose script is in segment 0x19, with its data in 0x0E. */
function miniRom(): Uint8Array {
  const MAIN = 0x2abca0;
  const LEVEL = 0x300000;
  const DATA = 0x310000;
  const w = new Writer().u32(0x80371240);
  // Main scripts: load behaviours (0x13), call the table, loop.
  w.at(MAIN)
    .u8(0x17, 0x0c, 0, 0x13).u32(0x320000, 0x320100) // LOAD_RAW 0x13
    .u8(0x00, 0x10, 0, 0x14).u32(0x330000, 0x330010, 0x14000000) // act select: skipped
    .u8(0x06, 0x08, 0, 0).u32(0x15000100) // JUMP_LINK table
    .u8(0x12, 0x08, 0, 1).u32(0); // CALL_LOOP (never reached)
  w.at(MAIN + 0x100)
    .u8(0x3c, 0x04, 1, 3) // GET level
    .u8(0x0c, 0x0c, 2, 0).u32(4, 0x15000200) // JUMP_IF level == 4
    .u8(0x0c, 0x0c, 2, 0).u32(9, 0x15000210)
    .u8(0x02, 0x04, 0, 0);
  w.at(MAIN + 0x200).u8(0x00, 0x10, 0, 0x19).u32(LEVEL, LEVEL + 0x100, 0x19000000);
  w.at(MAIN + 0x210).u8(0x00, 0x10, 0, 0x19).u32(LEVEL, LEVEL + 0x100, 0x19000000);
  w.at(MAIN + 0x300);
  // Level 9's script.
  w.at(LEVEL)
    .u8(0x1b, 0x04, 0, 0) // INIT_LEVEL
    .u8(0x17, 0x0c, 0, 0x0e).u32(DATA, DATA + 0x100)
    .u8(0x22, 0x08, 0, 0x55).u32(0x0e000080) // model 0x55
    .u8(0x1f, 0x08, 1, 0).u32(0x0e000000) // AREA 1
    .u8(0x24, 0x18, 0x1f, 0x55).u16(100, 200, 300, -45, 90, 0).u32(0x00080000, 0x13002250)
    .u8(0x2e, 0x08, 0, 0).u32(0x0e000040)
    .u8(0x26, 0x08, 0x0a, 9).u8(1, 0x0a, 0, 0) // WARP_NODE 0x0A -> level 9 area 1 node 0x0A
    .u8(0x20, 0x04, 0, 0) // END_AREA
    .u8(0x1f, 0x08, 2, 0).u32(0x0e000000)
    .u8(0x24, 0x18, 0x04, 0).u16(-5, 0, 5, 0, 0, 0).u32(0, 0x13003eac)
    .u8(0x20, 0x04, 0, 0)
    .u8(0x2b, 0x0c, 1, 0).u16(90, 1, 2, 3)
    .u8(0x12, 0x08, 0, 1).u32(0) // CALL_LOOP: level is running
    .u8(0x02, 0x04, 0, 0);
  w.at(DATA + 0x40).u8(...collision([[0, 0, 0], [0, 0, 100], [100, 0, 0]], [[0, 1, 2]]).bytes);
  return w.at(0x340000).done();
}

describe("courseOfLevel", () => {
  it("counts the ending as course 25, whose name hacks give to a level there", () => {
    expect(courseOfLevel(25)).toBe(25);
    expect(courseOfLevel(16)).toBe(0);
  });
});

describe("level script from ROM", () => {
  const rom = miniRom();
  it("lists the levels the table dispatches on", () => {
    expect(listRomLevels(rom)).toEqual([4, 9]);
  });
  it("runs a level's script: areas, terrain, objects, models, Mario", () => {
    const L = loadRomLevel(rom, 9)!;
    expect(L.warnings).toEqual([]);
    expect(L.areas.map((a) => [a.index, a.terrain])).toEqual([[1, 0x0e000040], [2, null]]);
    expect(L.objects).toEqual([
      { area: 1, acts: 0x1f, model: 0x55, pos: { x: 100, y: 200, z: 300 }, behParams: 0x00080000, behavior: 0x13002250, yaw: 90, angle: [-0x2000, 0x4000, 0] },
      { area: 2, acts: 0x04, model: 0, pos: { x: -5, y: 0, z: 5 }, behParams: 0, behavior: 0x13003eac, yaw: 0, angle: [0, 0, 0] },
    ]);
    expect(L.models.get(0x55)).toEqual({ geo: 0x0e000080 });
    expect(L.marioStart).toEqual({ area: 1, yaw: 90, pos: { x: 1, y: 2, z: 3 } });
    expect(L.warpNodes).toEqual([{ area: 1, id: 0x0a, destLevel: 9, destArea: 1, destNode: 0x0a }]);
    expect([...L.segments.keys()].sort((a, b) => a - b)).toEqual([0x0e, 0x13, 0x15, 0x19]);
    const at = segmentBytes(L.areas[0], L.areas[0].terrain!)!;
    expect(loadAreaTerrain(at.bytes, at.pos, null, null).count).toBe(1);
  });
  it("returns null for a level the ROM doesn't have", () => {
    expect(loadRomLevel(rom, 5)).toBeNull();
  });
});

describe("entry spawn", () => {
  const obj = (o: Partial<ScriptObject>): ScriptObject => ({
    area: 1, acts: 0x1f, model: 0, pos: { x: 0, y: 0, z: 0 },
    behParams: 0, behavior: 0, yaw: 0, angle: [0, 0, 0], ...o,
  });
  const load = (objects: ScriptObject[], nodes = [0x0a]): RomAreaLoad => ({
    level: 9, area: 1, areas: [1, 2], objects, terrain: null,
    marioStart: { area: 1, yaw: 135, pos: { x: -6558, y: 0, z: 6464 } },
    warpNodes: nodes.map((id) => ({ area: 1, id, destLevel: 9, destArea: 1, destNode: id })),
    source: null, models: new Map(), warnings: [],
  });
  const spin = 0x13002f74; // bhvSpinAirborneWarp
  it("is the warp object on node 0x0A, not MARIO_POS", () => {
    const L = load([
      obj({ pos: { x: 9, y: 9, z: 9 }, behParams: 0x000a0000, behavior: 0x13003eac }), // red coin: not a warp
      obj({ pos: { x: 1, y: 2, z: 3 }, behParams: 0x000b0000, behavior: spin }), // another node
      obj({ pos: { x: 100, y: 2000, z: -300 }, behParams: 0x000a0000, behavior: spin, yaw: 90 }),
      obj({ area: 2, pos: { x: 5, y: 5, z: 5 }, behParams: 0x000a0000, behavior: spin }), // other area
    ]);
    expect(romEntrySpawn(L, 1)).toEqual({ pos: { x: 100, y: 2000, z: -300 }, yaw: 90 });
  });
  it("follows the act, and the last placement wins", () => {
    const L = load([
      obj({ acts: 0x01, pos: { x: 1, y: 0, z: 0 }, behParams: 0x000a0000, behavior: spin }),
      obj({ acts: 0x02, pos: { x: 2, y: 0, z: 0 }, behParams: 0x000a0000, behavior: spin }),
      obj({ acts: 0x03, pos: { x: 3, y: 0, z: 0 }, behParams: 0x000a0000, behavior: spin }),
    ]);
    expect(romEntrySpawn(L, 1)?.pos.x).toBe(3);
    expect(romEntrySpawn(L, 2)?.pos.x).toBe(3);
    expect(romEntrySpawn(L, 4)).toBeNull();
  });
  it("is null without an entry node in the area", () => {
    const L = load([obj({ behParams: 0x000a0000, behavior: spin })], [0x0b]);
    expect(romEntrySpawn(L, 1)).toBeNull();
  });
});

describe("staticPieces", () => {
  it("places scenery by the matrix its collision is placed by", () => {
    const bhv = 0x13002a48;
    const preset = (type: number) => ({ type, defParam: 0, model: 5, behavior: bhv });
    const info = {
      ram: new Uint8Array(16),
      scale: { shift: 0, scale: 1, at: null },
      specialPresets: new Map([[1, preset(1)], [3, preset(3)]]),
    } as unknown as RomInfo;
    const pos = { x: 10, y: 20, z: 30 };
    const load = {
      area: 1,
      objects: [{ area: 1, acts: 0x1f, model: 5, pos, behParams: 0, behavior: bhv, angle: [0x4000, 0, 0] }],
      terrain: {
        specials: [
          { preset: 1, pos, extra: [0x3f] }, // rounded to an exact quarter turn
          { preset: 3, pos, extra: [0x40, 0, 0] }, // three params, none a yaw
        ],
      },
      models: new Map([[5, { dl: 0x80000100, layer: 1 }]]),
    } as unknown as RomAreaLoad;
    const near = staticPieces(info, load, 1, new Ram(new Uint8Array(16)), []).map((d) =>
      [...d.place!].map((v) => Math.round(v * 1e4) / 1e4 + 0),
    );
    expect(near).toEqual([
      [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 10, 20, 30, 1], // pitched
      [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 10, 20, 30, 1],
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1],
    ]);
  });
});
