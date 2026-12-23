import { beforeEach, describe, expect, it } from "vitest";
import { Teleporter, checkTeleportMessage } from "./teleport";
import type { TeleportMessage, TeleportResult } from "../../src/net/protocol";

const M = 0x33b170;
const POS = M + 0x3c;
const CAMERA = 0x33c698;
const FREEFALL = 0x0100088c;
const WALKING = 0x04000440;

class Game {
  mem = Buffer.alloc(0x800000);
  written: [number, number][] = [];
  opened = 0;
  closed = 0;
  now = 1000;
  results: TeleportResult[] = [];
  tp = new Teleporter(
    { readBytes: (a, n) => Buffer.from(this.mem.subarray(a & 0x1fffffff, (a & 0x1fffffff) + n)) },
    () => {
      this.opened++;
      return {
        words: (a, v) => {
          this.written.push([a & 0x1fffffff, v.length * 4]);
          v.forEach((w, i) => this.mem.writeUInt32BE(w, (a & 0x1fffffff) + i * 4));
        },
        close: () => void this.closed++,
      };
    },
  );
  constructor() {
    this.mem.writeUInt32BE(5000, 0x32d5d4);
    this.mem.writeInt16BE(9, 0x32ddf8);
    this.mem.writeInt16BE(1, 0x33baca);
    this.action = WALKING;
    this.mem.writeUInt32BE(0x80353000, M + 0x88);
    this.put(POS, 100, 200, 300, 7, -70, 8, 30, 1, 2);
    this.put(CAMERA, 100, 325, 300, 100, 700, 1300, 100, 325, 300, 100, 700, 1300);
    this.put(M + 0xbc, 9000); // falling from high up
  }
  put(a: number, ...v: number[]): void {
    v.forEach((f, i) => this.mem.writeFloatBE(f, a + i * 4));
  }
  get(a: number, n: number): number[] {
    return Array.from({ length: n }, (_, i) => this.mem.readFloatBE(a + i * 4));
  }
  get action(): number {
    return this.mem.readUInt32BE(M + 0xc);
  }
  set action(v: number) {
    this.mem.writeUInt32BE(v, M + 0xc);
  }
  go(more: Partial<TeleportMessage> = {}): void {
    this.tp.start({ type: "teleport", id: 5, level: 9, area: 1, pos: { x: -4000, y: 1000, z: 2000 }, ...more }, (r) => this.results.push(r), this.now);
  }
  frame(n = 1, also?: () => void): void {
    for (let i = 0; i < n; i++) {
      this.now += 33;
      this.mem.writeUInt32BE(this.mem.readUInt32BE(0x32d5d4) + 1, 0x32d5d4);
      also?.();
      this.tp.tick(this.now);
    }
  }
}

let g: Game;
beforeEach(() => {
  g = new Game();
});

describe("Teleporter", () => {
  it("puts Mario down at rest, without fall damage, and brings the camera", () => {
    g.go();
    expect(g.get(POS, 9)).toEqual([-4000, 1000, 2000, 0, 0, 0, 0, 0, 0]);
    expect(g.get(M + 0xbc, 1)).toEqual([1000]);
    expect([g.action, g.mem.readUInt32BE(M + 0x10)]).toEqual([FREEFALL, WALKING]);
    expect(g.get(CAMERA, 12)).toEqual([-4000, 1125, 2000, -4000, 1500, 3000, -4000, 1125, 2000, -4000, 1500, 3000]);
    expect(g.results).toEqual([]);
    g.frame(3);
    expect(g.results).toEqual([{ type: "teleport", id: 5, ok: true, detail: "", from: { x: 100, y: 200, z: 300 } }]);
    expect([g.opened, g.closed, g.tp.busy]).toEqual([1, 1, false]);
  });

  it("writes only to Mario and the camera, and nothing afterwards", () => {
    g.go();
    g.frame(3);
    const n = g.written.length;
    g.frame(30);
    expect(g.written).toHaveLength(n);
    for (const [a, len] of g.written) {
      expect((a >= M && a + len <= M + 0xc8) || (a >= CAMERA && a + len <= CAMERA + 48)).toBe(true);
    }
  });

  it("tries again when the game was just moving him itself", () => {
    g.go();
    g.put(POS, 103, 200, 303);
    g.frame(2);
    expect(g.results).toEqual([]);
    expect(g.get(POS, 3)).toEqual([-4000, 1000, 2000]);
    g.frame(2);
    expect(g.results[0]).toMatchObject({ ok: true, from: { x: 100 } });
  });

  it("gives up when the game won't have it", () => {
    g.go();
    g.frame(40, () => g.put(POS, 100, 200, 300));
    expect(g.results).toMatchObject([{ ok: false, detail: expect.stringContaining("putting Mario back") }]);
    expect(g.closed).toBe(1);
  });

  it("works while the emulator stands still", () => {
    g.go();
    g.tp.tick(g.now + 100);
    expect(g.results).toEqual([]);
    g.tp.tick(g.now + 500);
    expect(g.results).toMatchObject([{ ok: true }]);
  });

  it("leaves swimming and flying to the game to end", () => {
    for (const action of [0x380022c0, 0x10880899]) {
      g.action = action;
      g.go();
      expect(g.action).toBe(action);
      expect(g.get(POS, 1)).toEqual([-4000]);
    }
  });

  it.each<[string, (g: Game) => void]>([
    ["another level", (g) => g.mem.writeInt16BE(10, 0x32ddf8)],
    ["another level", (g) => g.mem.writeInt16BE(2, 0x33baca)],
    ["changing levels", (g) => g.mem.writeInt16BE(4, 0x33b238)],
    ["cutscene", (g) => void (g.action = 0x00001302)],
    ["cannon", (g) => void (g.action = 0x00001371)],
    ["first-person", (g) => void (g.action = 0x0c000227)],
    ["isn't in the level", (g) => void (g.action = 0)],
    ["holding", (g) => g.mem.writeUInt32BE(0x80340000, M + 0x7c)],
    ["riding", (g) => g.mem.writeUInt32BE(0x80340000, M + 0x84)],
  ])("refuses, touching nothing: %s", (word, prepare) => {
    prepare(g);
    g.go();
    expect(g.results).toMatchObject([{ ok: false, detail: expect.stringContaining(word), from: null }]);
    expect([g.opened, g.written.length]).toEqual([0, 0]);
  });

  it("stops when the level ends under it", () => {
    g.go();
    g.mem.writeInt16BE(10, 0x32ddf8);
    g.put(POS, 1, 2, 3);
    g.frame(3);
    expect(g.results).toMatchObject([{ ok: false }]);
    expect(g.get(POS, 3)).toEqual([1, 2, 3]);
  });

  it("answers every request, the overtaken one too", () => {
    g.go({ id: 1 });
    g.go({ id: 2 });
    g.frame(3);
    expect(g.results.map((r) => [r.id, r.ok])).toEqual([[1, false], [2, true]]);
  });
});

it("checkTeleportMessage takes a place in the level and nothing else", () => {
  const ok: TeleportMessage = { type: "teleport", id: 1, level: 9, area: 1, pos: { x: 1.5, y: 2, z: 3 } };
  expect(checkTeleportMessage(ok)).toBe(ok);
  for (const more of [{ id: "1" }, { level: 1.5 }, { pos: null }, { pos: [1, 2, 3] }, { pos: { x: 1, y: 2 } }, { pos: { x: 1, y: 2, z: 1e9 } }, { pos: { x: NaN, y: 2, z: 3 } }]) {
    expect(checkTeleportMessage({ ...ok, ...more } as TeleportMessage)).toBeNull();
  }
});
