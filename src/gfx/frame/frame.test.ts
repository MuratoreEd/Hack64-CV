import { describe, expect, it } from "vitest";
import { Ram } from "../ram";
import { walkGeoLayout } from "../../rom/geo";
import { findFrameList, interpretFrame, interpretStill, UnseenFinder } from "./frame";
import { combineFields, FrameInterpreter } from "./interpret";
import { invertRigid, multiply, rotateXyz } from "./matrix";
import type { FrameScene, Mat4 } from "./state";

// A little memory to write games into.
class Mem {
  readonly bytes = new Uint8Array(0x800000);
  private readonly dv = new DataView(this.bytes.buffer);
  readonly ram = new Ram(this.bytes);
  private at = 0;
  org(a: number): this {
    this.at = a & 0x7fffff;
    return this;
  }
  w(...words: number[]): this {
    for (const v of words) {
      this.dv.setUint32(this.at, v >>> 0);
      this.at += 4;
    }
    return this;
  }
  h(...halves: number[]): this {
    for (const v of halves) {
      this.dv.setInt16(this.at, v);
      this.at += 2;
    }
    return this;
  }
  f(...floats: number[]): this {
    for (const v of floats) {
      this.dv.setFloat32(this.at, v);
      this.at += 4;
    }
    return this;
  }
  mtx(a: number, m: Mat4, scale = 1): this {
    for (let i = 0; i < 16; i++) {
      const v = Math.round(m[i] * scale * 65536);
      this.dv.setInt16((a & 0x7fffff) + i * 2, v >> 16);
      this.dv.setUint16((a & 0x7fffff) + 32 + i * 2, v & 0xffff);
    }
    return this;
  }
  vtx(a: number, corners: number[][], rgba = [255, 255, 255, 255]): this {
    corners.forEach(([x, y, z, s = 0, t = 0], i) => {
      this.org(a + i * 16).h(x, y, z, 0, s, t);
      this.bytes.set(rgba, (a & 0x7fffff) + i * 16 + 12);
    });
    return this;
  }
}

const VTX = 0x80100000;
const LIST = 0x80110000;
const PROJ = 0x80120000;
const VIEW = 0x80120040;
const MODEL = 0x80120080;

const at = (x: number, y: number, z: number): Mat4 => rotateXyz([x, y, z], [0, 0, 0]);
const perspective = Float64Array.of(1.3, 0, 0, 0, 0, 1.7, 0, 0, 0, 0, -1.01, -1, 0, 0, -201, 0);
const camera = multiply(at(-100, -200, -300), rotateXyz([0, 0, 0], [0x0400, 0x1200, 0]));

const LOAD_PROJ = [0x01030040, PROJ];
const LOAD_VIEW = [0x01020040, VIEW];
const LOAD_MODEL = [0x01020040, MODEL];
const TRI = [0x04200030, VTX, 0xbf000000, 0x00000a14];
const UNLIT = [0xb6000000, 0x00020000];
const END = [0xb8000000, 0];

const corner = [[0, 0, 0], [10, 0, 0], [0, 10, 0]];

function mem(): Mem {
  return new Mem().mtx(PROJ, perspective).mtx(VIEW, camera).vtx(VTX, corner);
}

function run(m: Mem, ...list: number[]): FrameScene {
  m.org(LIST).w(...list, ...END);
  const it = new FrameInterpreter(m.ram, new Array(32).fill(0), { camera });
  it.run(LIST);
  return it.scene;
}

const place = (s: FrameScene, vertex: number): number[] =>
  [...s.vertices.center.slice(vertex * 3, vertex * 3 + 3)].map((v) => Math.round(v * 10) / 10 + 0);
const rgba = (a: Uint8Array, vertex: number): number[] => [...a.slice(vertex * 4, vertex * 4 + 4)];

describe("frame interpreter: where things are", () => {
  it("puts terrain back where the level has it, exactly", () => {
    const s = run(mem(), ...LOAD_PROJ, ...LOAD_VIEW, ...UNLIT, ...TRI);
    expect(s.draws).toHaveLength(1);
    expect(s.draws[0]).toMatchObject({ space: "world", terrain: true, count: 3 });
    expect([...s.vertices.center.slice(0, 9)]).toEqual(corner.flat());
  });

  it("undoes the camera for what moves", () => {
    const model = rotateXyz([1000, 50, -400], [0, 0x4000, 0]);
    const m = mem().mtx(MODEL, multiply(model, camera));
    const s = run(m, ...LOAD_PROJ, ...LOAD_MODEL, ...UNLIT, ...TRI);
    expect(s.draws[0].terrain).toBe(false);
    expect(place(s, 0)).toEqual([1000, 50, -400]);
    expect(place(s, 1)).toEqual([1000, 50, -410]); // +X turned to -Z
  });

  it("reads matrices a hack has scaled whole", () => {
    const m = mem().mtx(VIEW, camera, 0.375);
    const s = run(m, ...LOAD_PROJ, ...LOAD_VIEW, ...UNLIT, ...TRI);
    expect(s.draws[0].terrain).toBe(true);
    expect(place(s, 1)).toEqual([10, 0, 0]);
  });

  it("keeps a billboard's corners apart from where it hangs", () => {
    // Faces the eye: no rotation left in the matrix.
    const eye = multiply(at(500, 0, 0), camera);
    const board = at(eye[12], eye[13], eye[14]);
    const s = run(mem().mtx(MODEL, board), ...LOAD_PROJ, ...LOAD_MODEL, ...UNLIT, ...TRI);
    for (const v of [0, 1, 2]) expect(place(s, v)).toEqual([500, 0, 0]);
    expect([...s.vertices.offset.slice(0, 9)]).toEqual(corner.flat());
  });

  it("pushes and pops matrices", () => {
    const m = mem().mtx(MODEL, at(7, 0, 0));
    const s = run(
      m, ...LOAD_PROJ, ...LOAD_VIEW, ...UNLIT,
      0x01040040, MODEL, ...TRI, // push, multiply
      0xbd000000, 0, ...TRI,
    );
    expect(place(s, 0)).toEqual([7, 0, 0]);
    expect(place(s, 3)).toEqual([0, 0, 0]);
  });

  it("tells the sky, the world and the HUD apart by the projection", () => {
    const ortho = 0x801200c0;
    const flat = Float64Array.of(2 / 320, 0, 0, 0, 0, 2 / 240, 0, 0, 0, 0, -1, 0, -1, -1, 0, 1);
    const m = mem().mtx(ortho, flat).mtx(MODEL, at(0, 0, 0));
    const load = [0x01030040, ortho, ...LOAD_MODEL];
    const s = run(m, ...UNLIT, ...load, ...TRI, ...LOAD_PROJ, ...LOAD_VIEW, ...TRI, ...load, ...TRI);
    expect(s.draws.map((d) => d.space)).toEqual(["backdrop", "world", "overlay"]);
  });
});

describe("frame interpreter: how things look", () => {
  const start = [...LOAD_PROJ, ...LOAD_VIEW];

  it("lights a normal by ambient plus what faces the light", () => {
    const AMB = 0x80130000;
    const DIR = 0x80130010;
    const m = mem();
    m.org(AMB).w(0x40404000, 0x40404000);
    m.org(DIR).w(0x80808000, 0x80808000, 0x00007f00); // from the eye
    // A normal pointing at the eye, then one pointing away.
    const inv = invertRigid(camera);
    const n = [8, 9, 10].map((i) => Math.round(inv[i] * 127));
    m.vtx(VTX, corner, [...n.map((v) => v & 0xff), 200]);
    m.vtx(VTX + 0x100, corner, [...n.map((v) => -v & 0xff), 200]);
    const lights = [0xbc000002, 0x80000040, 0x03860010, DIR, 0x03880010, AMB];
    const s = run(m, ...start, ...lights, ...TRI, 0x04200030, VTX + 0x100, 0xbf000000, 0x00000a14);
    const [front, , , away] = [0, 1, 2, 3].map((v) => rgba(s.vertices.shade, v));
    expect(front[0]).toBeGreaterThan(0xbc);
    expect(front[0]).toBeLessThanOrEqual(0xc0);
    expect(away).toEqual([0x40, 0x40, 0x40, 200]); // alpha is the vertex's own
  });

  it("culls the side the geometry mode says", () => {
    const s = run(
      mem(), ...start, ...UNLIT, ...TRI, // starts culling back faces
      0xb6000000, 0x00002000, ...TRI,
      0xb7000000, 0x00001000, ...TRI,
      0xb7000000, 0x00003000, ...TRI,
    );
    expect(s.draws.map((d) => d.material.cull)).toEqual(["back", "none", "front"]);
  });

  it("carries primitive and environment colours to each triangle", () => {
    // Combine that uses both: (prim - env) * shade + env.
    const s = run(
      mem(), ...start, ...UNLIT, 0xfc35a6ff, 0xff5dfeff,
      0xfa000000, 0x11223344, 0xfb000000, 0x55667788, ...TRI,
      0xfa000000, 0x01020304, ...TRI,
    );
    expect(rgba(s.vertices.prim, 0)).toEqual([0x11, 0x22, 0x33, 0x44]);
    expect(rgba(s.vertices.env, 0)).toEqual([0x55, 0x66, 0x77, 0x88]);
    expect(rgba(s.vertices.prim, 3)).toEqual([1, 2, 3, 4]);
  });

  it("works out blending and depth from the render mode", () => {
    const mode = (lo: number): number[] => [0xb900031d, lo];
    const s = run(
      mem(), ...start, ...UNLIT,
      ...mode(0x00552078), ...TRI, // opaque
      ...mode(0x00553078), ...TRI, // alpha-tested edges
      ...mode(0x005049d8), ...TRI, // translucent
      ...mode(0x00552d58), ...TRI, // opaque decal
    );
    const m = s.draws.map((d) => d.material);
    expect(m.map((x) => x.blend)).toEqual(["opaque", "cutout", "blend", "opaque"]);
    expect(m.map((x) => x.depthWrite)).toEqual([true, true, false, false]);
    expect(m.map((x) => x.decal)).toEqual([false, false, false, true]);
    expect(m.every((x) => x.depthTest)).toBe(true);
  });

  it("smooths textures, except in copy mode", () => {
    const image = [
      0xfd100000, 0x80150000, 0xf5100000, 0x07000000, 0xf3000000, 0x070ff000,
      0xf5100800, 0x00010040, 0xf2000000, 0x0003c03c,
    ];
    const rect = [0xe4040040, 0x00000000, 0xb4000000, 0, 0xb3000000, 0x10000400];
    const mode = (cycle: number): number[] => [0xba001402, cycle << 20, 0xba000c02, 0x2000];
    const s = run(mem(), ...image, 0xfcffffff, 0xfffcf279, ...mode(0), ...rect, ...mode(2), ...rect);
    expect(s.draws.map((d) => d.material.tex0?.linear)).toEqual([true, false]);
  });

  it("reads the two combiner cycles", () => {
    // G_CC_MODULATERGB, both cycles: (texel0 - 0) * shade + 0, alpha shade.
    const [a, b] = combineFields(0x121824, 0xff33ffff >>> 0);
    expect([a.a, a.c]).toEqual([1, 4]);
    expect(b.c).toBe(4);
  });
});

describe("frame interpreter: lists", () => {
  it("survives a list that never ends or leaves memory", () => {
    const m = mem();
    m.org(LIST).w(0x06010000, LIST); // jumps to itself
    const it1 = new FrameInterpreter(m.ram, new Array(32).fill(0), { camera });
    it1.run(LIST);
    expect(it1.scene.truncated).toBe(true);
    expect(run(m, 0x06000000, 0x8f000000).truncated).toBe(true);
  });

  it("counts commands it doesn't know and carries on", () => {
    const s = run(mem(), 0xd5000000, 0, ...LOAD_PROJ, ...LOAD_VIEW, ...UNLIT, ...TRI);
    expect(s.unknown.get(0xd5)).toBe(1);
    expect(s.draws).toHaveLength(1);
  });

  it("places still pieces as the level does", () => {
    const m = mem();
    m.org(LIST).w(...UNLIT, ...TRI, ...END);
    const s = interpretStill(
      m.ram, new Array(32).fill(0),
      [{ addr: LIST, layer: 1 }, { addr: LIST, layer: 5, place: at(0, 90, 0) }],
      camera,
    );
    expect(s.draws.map((d) => d.material.blend)).toEqual(["opaque", "blend"]);
    expect(place(s, 0)).toEqual([0, 0, 0]);
    expect(place(s, 3)).toEqual([0, 90, 0]);
  });
});

describe("a whole frame", () => {
  const POOL = 0x80214550; // the odd frames' buffer
  const ROOT = 0x80140000;
  const AREA = 0x80141000;
  const ROOM = [0x80110000, 0x80111000];
  const OBJ = 0x8033d488 + 3 * 0x260;
  const PART = 0x80112000;

  /** A level of two rooms, one drawn, and one object with an animated part. */
  function game(drawObject: boolean): Mem {
    const m = mem();
    m.org(0x8032d5d4).w(101);
    m.org(0x8032ddcc).w(AREA).org(AREA + 4).w(ROOT);
    m.org(0x8033baca).h(1);
    const node = (a: number, type: number, next: number, child: number, dl = 0, flags = 0x101): void => {
      m.org(a).h(type, flags).w(next, next, 0, child, dl);
    };
    node(ROOT, 1, ROOT, ROOT + 0x100);
    node(ROOT + 0x100, 0x114, ROOT + 0x200, 0);
    node(ROOT + 0x200, 0x1b, ROOT + 0x300, 0, ROOM[0]);
    node(ROOT + 0x300, 0x1b, ROOT + 0x400, 0, ROOM[1]);
    node(ROOT + 0x400, 0x1b, ROOT + 0x100, 0, 0x80113000, 0x100); // switched off
    for (const a of [...ROOM, PART]) m.org(a).w(...UNLIT, ...TRI, ...END);

    // The object: at (100, 0, 0), its part 5 up, turned a quarter by frame 1
    // of its animation.
    const model = ROOT + 0x800;
    m.org(model).h(0x19, 0x101).w(model, model, 0, 0, PART).h(0, 5, 0);
    m.org(OBJ).h(0x18, 0x21);
    m.org(OBJ + 0x14).w(model).org(OBJ + 0x18).w(0x01010000);
    m.org(OBJ + 0x20).f(100, 0, 0, 1, 1, 1);
    const anim = ROOT + 0x900;
    m.org(OBJ + 0x3c).w(anim).h(1);
    m.org(OBJ + 0x74).h(1);
    m.org(anim).h(0, 0, 0, 0, 2, 0).w(anim + 0x40, anim + 0x20);
    m.org(anim + 0x20).h(1, 0, 1, 0, 1, 0, 1, 0, 2, 1, 1, 0);
    m.org(anim + 0x40).h(0, 0, 0x4000);

    const list = [...LOAD_PROJ, ...LOAD_VIEW, 0x06000000, ROOM[0]];
    if (drawObject) {
      const part = rotateXyz([0, 5, 0], [0, 0x4000, 0]);
      m.mtx(MODEL, multiply(multiply(part, at(100, 0, 0)), camera));
      list.push(...LOAD_MODEL, 0x06000000, PART);
    }
    m.org(POOL).w(...list, 0xe9000000, 0, ...END);
    m.org(0x8033b06c).w(POOL + list.length * 4 + 16);
    return m;
  }

  it("is found in the buffer of its own frame, once finished", () => {
    const m = game(false);
    expect(findFrameList(m.ram)?.start).toBe(POOL);
    m.org(0x8032d5d4).w(102);
    expect(findFrameList(m.ram)).toBeNull();
  });

  it("adds the room and the object the game left out", () => {
    const m = game(false);
    const f = interpretFrame(m.ram)!;
    expect(f.draws.map((d) => d.source)).toEqual([ROOM[0]]);
    const { rooms, objects } = new UnseenFinder().find(m.ram, f);
    expect(rooms!.draws.map((d) => d.source)).toEqual([ROOM[1]]);
    expect(objects!.draws.map((d) => d.source)).toEqual([PART]);
    expect(place(objects!, 0)).toEqual([100, 5, 0]);
    expect(place(objects!, 1)).toEqual([100, 5, -10]); // turned by its animation
  });

  it("doesn't add an object the game drew", () => {
    const m = game(true);
    const { objects } = new UnseenFinder().find(m.ram, interpretFrame(m.ram)!);
    expect(objects).toBeNull();
  });

  it("gives each object the look its own state picks, not the last one drawn", () => {
    // ! boxes: one model for all, a switch in it for the colour.
    const SWITCH = 0x80160000;
    const CASES = [0, 1, 2, 3].map((i) => SWITCH + 0x100 + i * 0x40);
    const lists = CASES.map((_, i) => 0x80161000 + i * 0x100);
    const looks = (states: number[], func: number, selected: number): number[] => {
      const m = game(false);
      const one = m.bytes.slice(OBJ & 0x7fffff, (OBJ & 0x7fffff) + 0x260);
      m.org(SWITCH).h(0x10c, 1).w(SWITCH, SWITCH, 0, CASES[0], func, 0).h(4, selected);
      CASES.forEach((c, i) => {
        m.org(c).h(0x1b, 0x101).w(CASES[(i + 3) % 4], CASES[(i + 1) % 4], SWITCH, 0, lists[i]);
        m.org(lists[i]).w(...UNLIT, ...TRI, ...END);
      });
      states.forEach((state, i) => {
        const o = OBJ + i * 0x260;
        m.bytes.set(one, o & 0x7fffff);
        m.org(o + 2).h(1); // no animation
        m.org(o + 0x14).w(SWITCH);
        m.org(o + 0x20).f(100 + 500 * i, 0, 0);
        m.org(o + 0xf0).w(state);
      });
      return new UnseenFinder().find(m.ram, interpretFrame(m.ram)!).objects!.draws.map((d) => lists.indexOf(d.source));
    };
    expect(looks([3, 2, 0, 1], 0x8029db48, 0)).toEqual([3, 2, 0, 1]);
    expect(looks([9], 0x8029db48, 2)).toEqual([0]); // past the last case: the first
    expect(looks([3], 0x80290000, 2)).toEqual([2]); // some other switch: as it stands
  });

  it("leaves out what the game hides on purpose, not what it dropped", () => {
    const m = game(false);
    m.org(OBJ + 2).h(0x20); // not rendered
    const f = interpretFrame(m.ram)!;
    expect(new UnseenFinder().find(m.ram, f).objects).toBeNull();
    m.org(OBJ + 0x74).h(3); // ... for being far away
    expect(new UnseenFinder().find(m.ram, f).objects).not.toBeNull();
    m.org(OBJ + 0x74).h(1);
    m.org(OBJ + 0x218).w(0x80150000); // solid, and out of its drawing distance
    m.org(OBJ + 0x15c).f(5000).org(OBJ + 0x19c).f(4000);
    expect(new UnseenFinder().find(m.ram, f).objects).not.toBeNull();
    m.org(OBJ + 2).h(0x31); // invisible
    expect(new UnseenFinder().find(m.ram, f).objects).toBeNull();
  });
});

describe("geo layouts place their lists", () => {
  it("through the nodes around them, and only once", () => {
    const m = new Mem();
    m.org(0x1000).w(
      0x04000000, // open the root
      0x11000064, 0x00000000, // translate 100, 0, 0
      0x04000000,
      0x15010000, 0x80000100,
      0x1d000000, 0x00020000, // scale 2
      0x04000000,
      0x15010000, 0x80000200,
      0x05000000,
      0x15010000, 0x80000100, // the same list, same place
      0x05000000,
      0x15010000, 0x80000300,
      0x0d000000, 0x03e82710, // only from far away
      0x04000000,
      0x15010000, 0x80000400,
      0x05000000,
      0x05000000,
      0x01000000,
    );
    const lists = walkGeoLayout(m.ram, new Array(32).fill(0), 0x80001000).displayLists;
    expect(lists.map((l) => l.addr & 0xfff)).toEqual([0x100, 0x200, 0x300]);
    expect([...lists[0].place!].slice(12, 15)).toEqual([100, 0, 0]);
    expect([lists[1].place![0], lists[1].place![12]]).toEqual([2, 100]);
    expect(lists[2].place).toBeUndefined();
  });
});
