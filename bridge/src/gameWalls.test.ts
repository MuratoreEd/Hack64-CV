import { beforeEach, describe, expect, it } from "vitest";
import { PageLog } from "./frameWatch";
import { GameWalls, checkWallsMessage, listWords, nearestQuads } from "./gameWalls";
import { WALLS_TAG } from "../../src/ingame/tag";
import { Ram } from "../../src/gfx/ram";
import { collectAreaDisplayLists } from "../../src/gfx/graph";
import { interpretFrame } from "../../src/gfx/frame/frame";
import type { WallsMessage } from "../../src/net/protocol";

const SIZE = 0x800000;
const TIMER = 0x8032d5d4;
const AREA = 0x80100000;
const ROOT = 0x80100100;
const CAMERA = 0x80100200;
const TERRAIN = 0x80100300;
const TREES = 0x80100400;
const WATER_LIST = 0x100800;

const quad = (x: number, y = 0, z = 0): number[] => [x, y, z, x + 10, y, z, x + 10, y + 50, z, x, y + 50, z];
const walls = (n: number, more: Partial<WallsMessage> = {}): WallsMessage => ({
  type: "walls", on: true, level: 9, area: 1,
  groups: [{ color: 0xff2d6f, quads: Array.from({ length: n }, (_, i) => quad(i * 20)).flat() }],
  ...more,
});

/** A game that draws its scene graph every frame, and objects when what it
 * may still be drawing is written to. */
class Game {
  mem = Buffer.alloc(SIZE);
  now = 1_000_000;
  log = new PageLog(SIZE);
  writes: [number, number][] = [];
  opened = 0;
  closed = 0;
  /** Lists the last frames drew: address and end. */
  inFlight: [number, number][][] = [];
  walls: GameWalls;

  constructor() {
    this.level();
    this.mem.writeInt16BE(9, 0x32ddf8);
    this.mem.writeInt16BE(1, 0x33baca);
    this.walls = this.program();
  }
  /** The tool, started afresh. */
  program(): GameWalls {
    return new GameWalls(
      { readBytes: (a, n) => Buffer.from(this.mem.subarray(a & 0x1fffffff, (a & 0x1fffffff) + n)) },
      this.log,
      () => {
        this.opened++;
        return {
          words: (a, v) => {
            const at = a & 0x1fffffff;
            for (const [from, to] of this.inFlight.flat()) {
              if (at < to && at + v.length * 4 > from) throw new Error(`wrote to a list being drawn: ${a.toString(16)}`);
            }
            this.writes.push([at, v.length * 4]);
            v.forEach((w, i) => this.mem.writeUInt32BE(w, at + i * 4));
          },
          close: () => void this.closed++,
        };
      },
    );
  }
  w32(a: number, ...v: number[]): void {
    v.forEach((w, i) => this.mem.writeUInt32BE(w >>> 0, (a & 0x1fffffff) + i * 4));
  }
  u32(a: number): number {
    return this.mem.readUInt32BE(a & 0x1fffffff);
  }
  /** Load the level: its graph, built anew. */
  level(): void {
    this.w32(0x8032ddcc, AREA);
    this.w32(AREA + 4, ROOT);
    this.w32(ROOT, 0x00010001, ROOT, ROOT, 0, CAMERA);
    this.w32(CAMERA, 0x01140001, CAMERA, CAMERA, ROOT, TERRAIN);
    this.w32(TERRAIN, 0x001b0101, TREES, TREES, CAMERA, 0, WATER_LIST);
    this.w32(TREES, 0x001b0401, TERRAIN, TERRAIN, CAMERA, 0, WATER_LIST);
    this.w32(0x80000000 + WATER_LIST, 0xb8000000, 0);
  }
  /** What of ours the scene holds: the list each of our nodes draws. */
  drawn(): number[] {
    const out: number[] = [];
    for (let n = this.u32(TERRAIN + 8), i = 0; n !== TERRAIN && i < 20; n = this.u32(n + 8), i++) {
      if (this.u32(n + 0x18) === WALLS_TAG) out.push(this.u32(n + 0x14));
    }
    return out;
  }
  quads(list = this.drawn()[0]): number {
    let n = 0;
    for (let pc = list; list && this.u32(pc) !== 0xb8000000; pc += 8) {
      if (pc > list + 0x40000) throw new Error("the list never ends");
      if (this.u32(pc) === 0xbf000000) n++;
    }
    return n / 2;
  }
  frame(count = 1): void {
    for (let i = 0; i < count; i++) {
      this.now += 33;
      this.w32(TIMER, this.u32(TIMER) + 1);
      this.inFlight.push(this.drawn().filter(Boolean).map((l) => {
        let end = l;
        while (this.u32(end) !== 0xb8000000) end += 8;
        return [l, end + 8 + this.quads(l) * 64];
      }));
      if (this.inFlight.length > 2) this.inFlight.shift();
      this.log.update((into) => (this.mem.copy(into), true), 0, true, this.now);
      this.walls.tick(this.now);
    }
  }
  save(): Buffer {
    return Buffer.from(this.mem);
  }
  load(b: Buffer): void {
    b.copy(this.mem);
    this.inFlight = [];
  }
}

let g: Game;
beforeEach(() => {
  g = new Game();
  g.w32(TIMER, 5000);
  g.frame(150);
});

describe("GameWalls", () => {
  it("writes nothing, and can't, while the switch is off", () => {
    expect([g.opened, g.writes.length]).toEqual([0, 0]);
    g.walls.set(walls(3, { on: false }));
    g.frame(8);
    expect([g.opened, g.writes.length]).toEqual([0, 0]);
  });

  it("draws them, and leaves no trace when switched off", () => {
    const before = g.save();
    g.walls.set(walls(7));
    g.frame(8);
    expect(g.quads()).toBe(7);
    expect(g.walls.status).toMatchObject({ state: "on", shown: 7, total: 7 });
    g.walls.set(null);
    expect(g.drawn()).toEqual([]);
    g.frame(8);
    before.writeUInt32BE(g.u32(TIMER), TIMER & 0x1fffffff);
    expect(Buffer.compare(before, g.mem)).toBe(0);
    expect(g.closed).toBe(g.opened);
  });

  it("writes to nothing of the game's but one link", () => {
    g.walls.set(walls(7));
    g.frame(10);
    expect(g.writes.filter(([at]) => at < 0x400000)).toEqual([[(TERRAIN + 8) & 0x1fffffff, 4]]);
  });

  it("never writes to a list being drawn, however often the walls change", () => {
    for (let i = 0; i < 60; i++) {
      g.walls.set(walls(1 + (i % 9)));
      g.frame(1 + (i % 3)); // the fake game throws if it does
    }
    g.frame(8);
    expect(g.quads()).toBe(1 + (59 % 9));
    g.walls.set(walls(0));
    g.frame(8);
    expect(g.drawn()).toEqual([0]);
  });

  it("draws the nearest when there are too many, and follows Mario", () => {
    g.walls.set(walls(3000, { groups: [{ color: 1, quads: Array.from({ length: 3000 }, (_, i) => quad(i * 10)).flat() }] }));
    g.frame(8);
    expect(g.quads()).toBe(1024);
    const leftmost = (): number => {
      const list = g.drawn()[0];
      let least = Infinity;
      for (let pc = list; g.u32(pc) !== 0xb8000000; pc += 8) {
        if (g.u32(pc) >>> 24 === 4) least = Math.min(least, g.mem.readInt16BE(g.u32(pc + 4)));
      }
      return least;
    };
    expect(leftmost()).toBe(0);
    g.mem.writeFloatBE(29000, 0x33b1ac);
    g.frame(8);
    expect(leftmost()).toBeGreaterThan(10000);
    expect(g.quads()).toBe(1024);
  });

  it("keeps away from memory the game uses, now and then included", () => {
    g.mem.fill(1, 0x7e0000, 0x7e0010);
    g.frame(1);
    g.mem.fill(0, 0x7e0000, 0x7e0010); // zero again, but not unused
    g.walls.set(walls(3));
    g.frame(8);
    const at = g.drawn()[0];
    expect(at).toBeLessThan(0x7e0000 - 0x4000);
  });

  it("gives the block up as soon as the game writes to it", () => {
    g.walls.set(walls(3));
    g.frame(8);
    const first = g.drawn()[0];
    g.w32(0x80000000 + first + 0x9000, 0x1234);
    g.walls.tick(g.now);
    expect(g.drawn()).toEqual([]);
    expect(g.u32(0x80000000 + first + 0x9000)).toBe(0x1234); // theirs now
    g.frame(8);
    expect(g.drawn()[0]).toBeLessThan(first);
    for (let i = 0; i < 2; i++) {
      g.w32(0x80000000 + g.drawn()[0] + 0x9000, 0x1234);
      g.frame(8);
    }
    expect(g.drawn()).toEqual([]);
    expect(g.walls.status.state).toBe("failed");
  });

  it("says so when no memory is free, or there is none to use", () => {
    for (let at = 0x400000; at < SIZE; at += 0x8000) g.w32(0x80000000 + at, 1);
    g.walls.set(walls(3));
    g.frame(10);
    expect(g.walls.status.state).toBe("searching");
    g.frame(500);
    expect(g.walls.status.state).toBe("failed");
    expect(g.writes).toEqual([]);
    const small = new GameWalls({ readBytes: () => Buffer.alloc(12) }, new PageLog(0x400000), () => { throw new Error("no"); });
    small.set(walls(3));
    small.tick(0);
    expect(small.status).toMatchObject({ state: "failed", detail: expect.stringContaining("8 MB") });
  });

  it("goes with the level and comes back with it", () => {
    g.walls.set(walls(3));
    g.frame(8);
    g.level(); // the same again: the graph is new
    g.frame(8);
    expect(g.quads()).toBe(3);
    g.mem.writeInt16BE(12, 0x32ddf8); // another level, graph and all
    g.level();
    g.frame(8);
    expect(g.drawn()).toEqual([]);
    expect(g.walls.status.state).toBe("waiting");
    g.walls.set(walls(4, { level: 12 }));
    g.frame(8);
    expect(g.quads()).toBe(4);
  });

  it("hides the old level's walls when only the level number has changed yet", () => {
    g.walls.set(walls(3));
    g.frame(8);
    g.mem.writeInt16BE(12, 0x32ddf8);
    g.frame(1);
    expect(g.drawn()).toEqual([0]);
    g.mem.writeInt16BE(9, 0x32ddf8);
    g.frame(8);
    expect(g.quads()).toBe(3);
  });

  it("carries on after a savestate, made with the walls or without", () => {
    const without = g.save();
    g.walls.set(walls(3));
    g.frame(8);
    const withThree = g.save();
    g.walls.set(walls(8));
    g.frame(200);
    g.load(withThree);
    g.frame(8);
    expect([g.quads(), g.drawn().length]).toEqual([8, 1]);
    g.load(without);
    g.frame(8);
    expect([g.quads(), g.drawn().length]).toEqual([8, 1]);
    expect(g.walls.status.state).toBe("on");
  });

  it("isn't fooled by a savestate loading while it looks or writes", () => {
    const without = g.save();
    g.walls.set(walls(3));
    g.frame(8);
    // Part of it, a few looks (the game stands still), then the rest. The
    // scene graph sits below the game's clock, our block at the very top.
    for (const part of [0x200000, 0x600000, 0x7f0000, 0x200000, 0x600000]) {
      g.frame(100);
      const list = g.drawn()[0];
      g.inFlight = [];
      without.copy(g.mem, 0, 0, part);
      for (let k = 0; k < 4; k++) g.walls.tick((g.now += 10));
      without.copy(g.mem, part, part);
      // What we were writing just as it began, landing a moment too late.
      if (part < 0x700000) g.w32(0x80000000 + list, 0xe7000000, WALLS_TAG);
      expect(g.drawn()).toEqual([]);
      expect(g.u32(TERRAIN + 8)).toBe(TREES);
      g.frame(8);
      expect([g.quads(), g.drawn().length]).toEqual([3, 1]);
      expect(Math.abs(g.drawn()[0] - list)).toBeLessThan(0x18000); // the same block still
    }
    expect(g.walls.status.state).toBe("on");
    g.walls.set(null);
    g.frame(8);
    expect(g.mem.subarray(0x400000).every((b) => b === 0)).toBe(true);
  });

  it("takes over what an earlier run left in a savestate", () => {
    g.walls.set(walls(3));
    g.frame(8);
    const old = g.save();
    g.walls = g.program(); // killed, started again
    g.frame(8);
    expect(g.drawn()).toHaveLength(1); // off: hands off
    g.walls.set(walls(5));
    g.frame(8);
    expect([g.quads(), g.drawn().length]).toEqual([5, 1]);
    g.walls.set(null);
    g.frame(8);
    expect(g.drawn()).toEqual([]);
    g.load(old);
    g.walls.set(walls(2));
    g.walls.set(null); // on and straight off again
    g.frame(8);
    g.walls.set(walls(2));
    g.frame(8);
    g.walls.set(null);
    g.frame(8);
    expect(g.drawn()).toEqual([]);
  });

  it("takes them out when the program ends, even with the game stopped", () => {
    g.walls.set(walls(3));
    g.frame(8);
    const list = g.drawn()[0];
    g.walls.close();
    expect(g.drawn()).toEqual([]);
    expect(g.quads(list)).toBe(3); // a frame may be drawing it yet: left whole
    expect(g.closed).toBe(1);
  });
});

describe("the walls' display list", () => {
  it("is left out of the viewer's own pictures", () => {
    g.walls.set(walls(3));
    g.frame(8);
    const ram = new Ram(new Uint8Array(g.mem));
    expect(collectAreaDisplayLists(ram)!.map((l) => l.addr)).toEqual([WATER_LIST, WATER_LIST]);
    // A finished frame that calls it, and only it.
    const pool = 0x80207d00 + (g.u32(TIMER) & 1) * 0xc850;
    g.w32(pool, 0x06000000, g.drawn()[0], 0xe9000000, 0, 0xb8000000, 0);
    g.w32(0x8033b06c, pool + 24);
    const frame = interpretFrame(new Ram(new Uint8Array(g.mem)));
    expect(frame?.draws ?? []).toEqual([]);
  });

  it("loads four pieces at a time, sixteen corners", () => {
    const w = listWords(0x80700000, Array.from({ length: 5 }, (_, i) => [quad(-i), 0x102030]));
    const loads = [...w].map((v, i) => [v, w[i + 1]]).filter(([v], i) => i % 2 === 0 && v >>> 24 === 4 && i < 60);
    expect(loads.map(([v]) => v.toString(16))).toEqual(["4f00100", "4300040"]);
    const at = (loads[1][1] - 0x700000) / 4;
    expect([w[at] >> 16, w[at + 3].toString(16)]).toEqual([-4, "102030a0"]);
  });

  it("measures how near a piece is to its nearest point, not its corners", () => {
    const long = [-5000, 0, 0, 5000, 0, 0, 5000, 100, 0, -5000, 100, 0];
    const m = walls(0, { groups: [{ color: 1, quads: [...quad(300), ...long] }] });
    expect(nearestQuads(m, [0, 0, 50], 1)[0][0]).toEqual(long);
  });

  it("picks the nearest across colours, nearest first, ties within the budget", () => {
    const m = walls(0, {
      groups: [
        { color: 1, quads: [quad(500), quad(20), quad(20)].flat() },
        { color: 2, quads: [quad(0), quad(20), quad(900)].flat() },
      ],
    });
    expect(nearestQuads(m, [0, 0, 0], 3)).toEqual([[quad(0), 2], [quad(20), 1], [quad(20), 1]]);
    expect(nearestQuads(m, [0, 0, 0], 10)).toHaveLength(6);
  });
});

describe("checkWallsMessage", () => {
  it("takes the walls of a very large level", () => {
    // Treated as malformed once, so nothing was drawn: a level with 177,479.
    const m = walls(0, { groups: [{ color: 1, quads: new Array(12 * 180_000).fill(7) }] });
    expect(checkWallsMessage(m)).toBe(m);
  });

  it("takes shapes and colours, and nothing else", () => {
    const ok = walls(2);
    expect(checkWallsMessage(ok)).toBe(ok);
    const bad: unknown[] = [
      { ...ok, on: "yes" },
      { ...ok, level: 1.5 },
      { ...ok, groups: null },
      { ...ok, groups: [{ color: -1, quads: [] }] },
      { ...ok, groups: [{ color: 1, quads: [1, 2, 3] }] },
      { ...ok, groups: [{ color: 1, quads: new Array(12).fill(40000) }] },
      { ...ok, groups: [{ color: 1, quads: new Array(12).fill(0.5) }] },
      { ...ok, groups: [{ color: 1, quads: new Array(12).fill("0") }] },
    ];
    for (const m of bad) expect(checkWallsMessage(m as WallsMessage)).toBeNull();
  });
});
