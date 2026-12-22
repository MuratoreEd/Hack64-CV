import { describe, it, expect } from "vitest";
import { PAGE, RamMirror, decodeRamFrame, encodeRamFrame } from "../../src/net/ramFrame";
import { LiveFrames, type FrameHandlers } from "../../src/net/liveFrames";
import { FrameWatch, PageLog, probeFrame } from "./frameWatch";
import type { Rdram } from "./rdram";
import type { Surface } from "../../src/collision/surface";
import { SURFACE_FLAG_DYNAMIC } from "../../src/collision/constants";

const SIZE = 0x400000;
const buf = (u: Uint8Array): ArrayBuffer => u.buffer as ArrayBuffer;
const same = (b: Buffer): Buffer => b;

/** A game in a box: its memory, in the emulator's (word-swapped) order. */
class FakeGame {
  readonly mem = Buffer.alloc(SIZE);
  /** Runs right after a whole-memory read, before anything else. */
  afterRead: (() => void) | null = null;
  reads = 0;
  w32(addr: number, v: number): void {
    this.mem.writeUInt32LE(v >>> 0, addr & 0x1fffffff);
  }
  /** The game's loop from the tick to the end of the frame's display list. */
  frame(timer: number, finished = true): void {
    this.w32(0x8032d5d4, timer);
    const pool = 0x80207d00 + (timer & 1) * 0xc850;
    this.w32(pool + 0x100, 0xe9000000);
    this.w32(pool + 0x108, finished ? 0xb8000000 : 0x06000000);
    this.w32(0x8033b06c, pool + 0x110);
  }
  get rd(): Rdram {
    return {
      readBytes: (addr: number, len: number) => {
        const at = addr & 0x1fffffff;
        if (at + len > SIZE) throw new Error("past the end");
        return Buffer.from(this.mem.subarray(at, at + len)).swap32();
      },
      readRawInto: (into: Buffer) => {
        this.reads++;
        this.mem.copy(into);
        this.afterRead?.();
      },
      canonicalize: (b: Buffer) => void b.swap32(),
    } as unknown as Rdram;
  }
}

describe("RamFrame", () => {
  it("survives the trip, and refuses anything malformed", () => {
    const info = { seq: 3, gameFrame: 99, ramSize: SIZE, full: false, coherent: true };
    const msg = encodeRamFrame(info, [2, 5, 9], (p, into) => into.fill(p));
    const f = decodeRamFrame(buf(msg))!;
    expect(f).toMatchObject(info);
    expect([...f.pages]).toEqual([2, 5, 9]);
    expect(f.data[PAGE * 2]).toBe(9);
    expect(decodeRamFrame(buf(msg.slice(0, -1)))).toBeNull();
    expect(decodeRamFrame(new ArrayBuffer(10))).toBeNull();
    const bad = msg.slice();
    new DataView(bad.buffer).setUint16(24, 0x7fff); // a page past the end
    expect(decodeRamFrame(buf(bad))).toBeNull();
  });
});

describe("PageLog", () => {
  it("brings any viewer up to date, however far behind it is", () => {
    const log = new PageLog(SIZE);
    const mem = Buffer.alloc(SIZE);
    const step = (addr: number, v: number): void => {
      mem[addr] = v;
      log.update((into) => (mem.copy(into), true), 0, true);
    };
    step(0x1000, 1);
    const kept = new RamMirror();
    const lagging = new RamMirror();
    const first = decodeRamFrame(buf(log.message(0, same)))!;
    expect([...first.pages]).toEqual([1]); // zero pages stay home
    kept.apply(first);
    lagging.apply(first);
    let since = log.seq;
    const lagSince = since;
    for (const [addr, v] of [[0x5000, 7], [0x1000, 2], [0x9001, 4], [0x5000, 0]]) {
      step(addr, v);
      kept.apply(decodeRamFrame(buf(log.message(since, same)))!);
      since = log.seq;
      expect(Buffer.compare(Buffer.from(kept.bytes), mem)).toBe(0);
    }
    const catchUp = decodeRamFrame(buf(log.message(lagSince, same)))!;
    expect([...catchUp.pages]).toEqual([1, 5, 9]);
    lagging.apply(catchUp);
    expect(Buffer.compare(Buffer.from(lagging.bytes), mem)).toBe(0);
    expect(lagging.changed(0x80005ffc, 8)).toBe(true);
    expect(lagging.changed(0x80006000, 0x1000)).toBe(false);
  });

  it("can't be started by a partial message", () => {
    const log = new PageLog(SIZE);
    log.update((into) => ((into[0] = 1), true), 0, true);
    log.update((into) => ((into[0] = 2), true), 0, true);
    expect(new RamMirror().apply(decodeRamFrame(buf(log.message(1, same)))!)).toBe(false);
  });
});

describe("FrameWatch", () => {
  it("reads each finished frame once, and none that is being built", () => {
    const g = new FakeGame();
    g.frame(10);
    const w = new FrameWatch(g.rd);
    expect(w.poll(1000)).toBe(true);
    expect(w.log).toMatchObject({ gameFrame: 10, coherent: true, size: SIZE });
    expect(w.poll(1002)).toBe(false); // the same frame
    g.frame(11, false);
    expect(w.poll(1033)).toBe(false); // half built
    g.frame(11);
    expect(w.poll(1036)).toBe(true);
    expect(w.log.gameFrame).toBe(11);
    expect(g.reads).toBe(2);
  });

  it("drops a read the game ticked under, and takes the frame after it", () => {
    const g = new FakeGame();
    g.frame(10);
    const w = new FrameWatch(g.rd);
    w.poll(1000);
    g.frame(11);
    g.afterRead = () => g.frame(12, false);
    expect(w.poll(1033)).toBe(false);
    expect(w.log.gameFrame).toBe(10);
    g.afterRead = null;
    g.frame(12);
    expect(w.poll(1066)).toBe(true);
    expect(w.log).toMatchObject({ gameFrame: 12, coherent: true });
  });

  it("settles for what there is when no frame gets finished", () => {
    const g = new FakeGame();
    g.frame(10, false);
    const w = new FrameWatch(g.rd);
    expect(w.poll(1000)).toBe(true); // nothing read yet: at once
    expect(w.log.coherent).toBe(false);
    expect(w.poll(1100)).toBe(false);
    expect(w.poll(1300)).toBe(true);
  });

  it("knows a list head in the other frame's pool isn't this frame's", () => {
    const g = new FakeGame();
    g.frame(10);
    g.w32(0x8032d5d4, 11); // ticked, next pool not picked yet
    const read = (a: number, n: number): number[] =>
      Array.from({ length: n }, (_, i) => g.rd.readBytes(a + i * 4, 4).readUInt32BE(0));
    expect(probeFrame(read).finished).toBe(false);
  });
});

describe("LiveFrames", () => {
  const POOL = 0x80100000;
  /** A pool of flat floors, the ones from `statics` on belonging to objects. */
  function setup() {
    const mem = new Uint8Array(SIZE);
    const v = new DataView(mem.buffer);
    const pool = (count: number, statics: number, y: number[]): void => {
      v.setInt32(0x361170, count);
      v.setUint32(0x38ee9c, POOL);
      for (let i = 0; i < count; i++) {
        const at = (POOL & 0xffffff) + i * 0x30;
        v.setUint8(at + 4, i < statics ? 0 : SURFACE_FLAG_DYNAMIC);
        v.setInt16(at + 0x0c, y[i]); // vertex1[1]
        v.setFloat32(at + 0x20, 1); // normal.y
      }
    };
    const got: { surfaces: Surface[]; same: boolean }[] = [];
    const states: boolean[] = [];
    const objects: number[] = [];
    const snaps: Uint8Array[] = [];
    const h: FrameHandlers = {
      onSurfaces: (surfaces, same) => got.push({ surfaces, same }),
      onState: (_, coherent) => states.push(coherent),
      onObjects: (o) => objects.push(o.objects.length),
      onRdram: (b) => snaps.push(b),
    };
    const live = new LiveFrames(h);
    let seq = 0;
    const send = (coherent = true): void => {
      const pages = Array.from({ length: SIZE / PAGE }, (_, i) => i);
      const msg = encodeRamFrame(
        { seq: ++seq, gameFrame: seq, ramSize: SIZE, full: true, coherent },
        pages,
        (p, into) => into.set(mem.subarray(p * PAGE, (p + 1) * PAGE)),
      );
      live.take(decodeRamFrame(buf(msg))!);
    };
    return { v, pool, live, send, got, states, objects, snaps };
  }

  it("reparses only the object surfaces when only they moved", () => {
    const t = setup();
    t.pool(4, 3, [0, 10, 20, 30]);
    t.send();
    t.pool(5, 3, [0, 10, 20, 35, 40]);
    t.send();
    t.send(); // nothing new: nothing said
    expect(t.got.map((g) => g.same)).toEqual([false, true]);
    const [a, b] = t.got;
    expect(b.surfaces.slice(0, 3).every((s, i) => s === a.surfaces[i])).toBe(true);
    expect(b.surfaces.map((s) => s.vertices[0][1])).toEqual([0, 10, 20, 35, 40]);
    expect(b.surfaces[4].address).toBe(POOL + 4 * 0x30);
    t.pool(5, 3, [1, 10, 20, 35, 40]); // the level itself
    t.send();
    expect(t.got[2].same).toBe(false);
    expect(t.live.rawPool).toMatchObject({ count: 5, base: POOL });
  });

  it("keeps the last good pool while the level loads", () => {
    const t = setup();
    t.pool(2, 2, [0, 10]);
    t.send();
    t.v.setInt32(0x361170, -5);
    t.send(false);
    expect(t.got).toHaveLength(1);
    expect(t.states).toEqual([true, false]);
    expect(t.live.hasPool).toBe(true);
  });

  it("doesn't take what replaced the level's memory for collision", () => {
    const t = setup();
    t.pool(20, 20, new Array(20).fill(0));
    t.send();
    new Uint8Array(t.v.buffer, 0x100000 + 0x30 * 12, 0x30 * 8).fill(0x5a);
    t.send();
    expect(t.got).toHaveLength(1);
    expect(t.states).toEqual([true, false]);
  });

  it("reclassifies the pool when the wall threshold changes", () => {
    const t = setup();
    t.pool(1, 1, [0]);
    t.v.setFloat32(0x100000 + 0x1c, 0.99955);
    t.v.setFloat32(0x100000 + 0x20, 0.03);
    t.send();
    expect(t.got[0].surfaces[0].kind).toBe("floor");
    t.live.setWallThreshold(0.05);
    expect(t.got[1].surfaces[0].kind).toBe("wall");
  });

  it("waits for a finished frame before handing out a snapshot, within reason", () => {
    const t = setup();
    t.live.requestSnapshot();
    t.send(false);
    expect(t.snaps).toHaveLength(0);
    t.send(true);
    t.send(true);
    expect(t.snaps).toHaveLength(1);
    t.live.requestSnapshot();
    for (let i = 0; i < 6; i++) t.send(false);
    expect(t.snaps).toHaveLength(2);
  });
});
