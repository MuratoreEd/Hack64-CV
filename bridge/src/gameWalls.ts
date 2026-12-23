// Draw the invisible walls INSIDE the game. With teleport.ts, the only part of
// this tool that writes to the emulator's memory, and only while the switch is
// on.
//
// How: display lists, their vertices and one graph node go into a block of
// expansion memory nothing uses. One 32-bit write links the node into the
// level's scene graph, under the camera beside the terrain, and the game
// draws it like any other piece of the level, with its own camera and depth.
// Unlinking is one write too.
//
// The game never stops for any of this, so:
//   - what it may be reading is never written. There are two display lists:
//     the one not in use is rewritten, then one word points the node at it,
//     and the old one is left alone until the frames that drew it are done;
//   - the block is read back on every look and compared with what was put
//     there. If the game turns out to use that memory after all, the node is
//     unlinked at once and the block given up;
//   - a savestate brings back the memory of when it was made: with these
//     walls (they are taken over), without (they are linked again), or with
//     something else in the block (it is given up). While one is loading,
//     memory is part old, part new, and a node linked then could be wiped
//     with the link still there. So nothing is written unless the game's
//     clock was just seen ticking on as it should.

import { WALLS_TAG, WALLS_TAG_AT } from "../../src/ingame/tag.js";
import { US_GCURRENT_AREA } from "../../src/gfx/graph.js";
import type { WallsMessage, WallsStatus } from "../../src/net/protocol.js";

const TIMER = 0x8032d5d4;
const LEVEL = 0x8032ddf8;
const AREA = 0x8033baca;
const PLAY_MODE = 0x8033b238;
const CHANGE_LEVEL = 4;
const MARIO_POS = 0x8033b1ac;

const EXPANSION = 0x80400000;
const RDRAM_END = 0x80800000;
/** Empty space wanted on each side of the block: a buffer something fills now
 * and then is rarely this empty right to its edges. */
const MARGIN = 0x4000;
/** How long memory must have been empty and untouched to count as unused. */
const UNUSED_MS = 4000;
/** Frames until nothing being drawn can still point at an old list. */
const SETTLE = 3;
/** The timer moving on by more than this between looks: a savestate. */
const JUMP = 90;
/** Loading one takes a moment, in which memory is part old, part new. */
const LOADING_MS = 1000;
/** Ticks of the game's clock to see before writing anything: it stands still
 * while a savestate loads. */
const STEADY = 2;
/** How far Mario goes before the nearest walls are picked again. */
const REPICK = 300;
/** Say so when no unused memory has turned up for this long. */
const SEARCH_MS = 15000;
/** Give up for good after losing the block this often. */
const MAX_LOST = 3;

/** Pieces per list, the most first: what fits is what's used. */
const BUDGETS = [1024, 256];
const ALPHA = 0xa0;
/** Pieces one message may hold. Far above what a level gives (the largest
 * seen: 180,000), and still well within what a WebSocket message may be. */
export const MAX_QUADS = 1_000_000;

// The block: node, tag, layout, then the two lists.
const VERSION_AT = 0x1c;
const VERSION = 1;
const BUDGET_AT = 0x20;
const LISTS_AT = 0x40;
/** Each list: checksum and length first. */
const LIST_HEAD = 0x10;
const listSize = (budget: number): number =>
  LIST_HEAD + 8 * (6 + (budget / 4) * 9) + 8 + budget * 64;
const blockSize = (budget: number): number => LISTS_AT + 2 * align(listSize(budget));
const align = (n: number): number => Math.ceil(n / 16) * 16;

const inRam = (a: number): boolean => a >= 0x80000000 && a < RDRAM_END && a % 4 === 0;

/** The game's memory, as canonical big-endian. */
export interface GameMemory {
  readBytes(addr: number, len: number): Buffer;
}
/** Writes whole 32-bit words (that is how the emulator keeps them, so each
 * lands in one piece). Opened only when there is something to write. */
export interface GameWriter {
  words(addr: number, values: Uint32Array): void;
  close(): void;
}

/** A viewer's message, if it is one that makes sense. */
export function checkWallsMessage(m: WallsMessage): WallsMessage | null {
  if (typeof m.on !== "boolean" || !Number.isInteger(m.level) || !Number.isInteger(m.area)) return null;
  if (!Array.isArray(m.groups) || m.groups.length > 16) return null;
  let quads = 0;
  for (const g of m.groups) {
    if (!g || !Number.isInteger(g.color) || g.color < 0 || g.color > 0xffffff) return null;
    if (!Array.isArray(g.quads) || g.quads.length % 12 !== 0) return null;
    quads += g.quads.length / 12;
    if (quads > MAX_QUADS) return null;
    if (!g.quads.every((v) => Number.isInteger(v) && v >= -32768 && v <= 32767)) return null;
  }
  return m;
}

/** The pieces nearest to `pos`, as [corners, colour], at most `budget`. */
export function nearestQuads(
  m: WallsMessage,
  pos: readonly number[],
  budget: number,
): [quad: number[], color: number][] {
  // Runs again and again as Mario walks, over every piece of the level (well
  // over 100,000 in some): only the pieces that are picked get copied.
  const total = m.groups.reduce((n, g) => n + g.quads.length / 12, 0);
  const dist = new Float64Array(total);
  let n = 0;
  for (const { quads: q } of m.groups) {
    for (let i = 0; i < q.length; i += 12) {
      let d = 0;
      for (let k = i; k < i + 3; k++) {
        const [a, b, c, e] = [q[k], q[k + 3], q[k + 6], q[k + 9]];
        const p = pos[k - i];
        d += Math.max(Math.min(a, b, c, e) - p, 0, p - Math.max(a, b, c, e)) ** 2;
      }
      dist[n++] = d;
    }
  }
  const limit = total > budget ? dist.slice().sort()[budget - 1] : Infinity;
  const near: { d: number; quad: number[]; color: number }[] = [];
  n = 0;
  for (const { color, quads } of m.groups) {
    for (let i = 0; i < quads.length; i += 12) {
      const d = dist[n++];
      if (d <= limit) near.push({ d, quad: quads.slice(i, i + 12), color });
    }
  }
  if (total > budget) near.sort((a, b) => a.d - b.d);
  return near.slice(0, budget).map((q) => [q.quad, q.color]);
}

/** A display list of these pieces with its vertices, for address `at`. */
export function listWords(at: number, quads: readonly [number[], number][]): Uint32Array {
  const listAt = at + LIST_HEAD;
  const loads = Math.ceil(quads.length / 4);
  const vertsAt = align(listAt + 8 * (6 + loads + quads.length * 2));
  const w = new Uint32Array((vertsAt + quads.length * 64 - at) / 4);
  let p = LIST_HEAD / 4;
  const cmd = (a: number, b: number): void => {
    w[p++] = a;
    w[p++] = b;
  };
  cmd(0xe7000000, WALLS_TAG); // pipe sync, and our mark
  cmd(0xb6000000, 0x00022000); // no lighting, both sides
  cmd(0xfcffffff, 0xfffe793c); // colour: the vertices' own
  for (let i = 0; i < quads.length; i += 4) {
    const n = Math.min(4, quads.length - i) * 4;
    cmd((0x04000000 | ((n - 1) << 20) | (n * 16)) >>> 0, (vertsAt + i * 64) & 0x1fffffff);
    for (let v = 0; v < n; v += 4) {
      cmd(0xbf000000, (v * 10 << 16) | ((v + 1) * 10 << 8) | ((v + 2) * 10));
      cmd(0xbf000000, (v * 10 << 16) | ((v + 2) * 10 << 8) | ((v + 3) * 10));
    }
  }
  cmd(0xe7000000, 0);
  cmd(0xb7000000, 0x00022000); // as it was
  cmd(0xb8000000, 0);
  p = (vertsAt - at) / 4;
  for (const [q, color] of quads) {
    for (let c = 0; c < 12; c += 3) {
      w[p++] = ((q[c] & 0xffff) << 16) | (q[c + 1] & 0xffff);
      w[p++] = (q[c + 2] & 0xffff) << 16;
      w[p++] = 0;
      w[p++] = (color << 8) | ALPHA;
    }
  }
  w[1] = w.length;
  w[0] = checksum(w);
  return w;
}

/** Of a list, from its length on. */
function checksum(w: Uint32Array): number {
  let h = 0x811c9dc5;
  for (let i = 1; i < w.length; i++) h = Math.imul(h ^ w[i], 0x01000193);
  return h >>> 0;
}

/** Where the emulator's memory has been empty, and for how long (PageLog). */
export interface EmptyMemory {
  readonly size: number;
  readonly everFinished: boolean;
  /** Has [from, to) been all zero, untouched, since `time`? */
  emptySince(from: number, to: number, time: number): boolean;
}

export class GameWalls {
  private want: WallsMessage | null = null;
  private out: GameWriter | null = null;
  private block = 0;
  private budget = 0;
  /** What the block holds, as far as we know. */
  private mirror: Uint32Array = new Uint32Array(0);
  /** The list the node points at (or last did), and when the other one was
   * let go (null: long ago). */
  private active = 0;
  private retiredAt: number | null = null;
  private lastTimer = -1;
  private jumpedAt = -Infinity;
  private steady = 0;
  private linked = false;
  private dirty = false;
  private pickedAt: number[] | null = null;
  /** Unlinked, and to be wiped once nothing can still be drawing it. */
  private wipeAt: number | null = null;
  private lost = 0;
  private searchingSince: number | null = null;
  private shown = 0;
  private total = 0;
  private state: WallsStatus["state"] = "off";
  private detail = "";

  constructor(
    private readonly mem: GameMemory,
    private readonly empty: EmptyMemory,
    private readonly open: () => GameWriter,
  ) {}

  get status(): WallsStatus {
    const { state, detail, shown, total } = this;
    return { type: "walls", state, detail, shown, total };
  }

  /** The switch, and the walls. */
  set(m: WallsMessage | null): void {
    if (m && !m.on) m = null;
    if (m) {
      if (!this.want) {
        this.lost = 0;
        this.searchingSince = null;
        this.wipeAt = null;
        this.steady = 0;
        this.linked = false;
        this.lastTimer = -1;
        this.say("searching");
      }
      this.want = m;
      this.total = m.groups.reduce((n, g) => n + g.quads.length / 12, 0);
      this.dirty = true;
      return;
    }
    if (!this.want) return;
    this.want = null;
    this.say("off");
    this.takeOut();
  }

  /** Look after things: call it often, a few times a frame at most. Throws
   * when the emulator is gone. */
  tick(now: number): void {
    if (!this.want) {
      if (this.wipeAt !== null) this.wipe();
      return;
    }
    if (this.state === "failed" && this.lost >= MAX_LOST) return;
    const timer = this.u32(TIMER);
    if (this.lastTimer >= 0 && (timer < this.lastTimer || timer - this.lastTimer > JUMP)) {
      this.jumpedAt = now;
      this.steady = 0;
    } else if (timer !== this.lastTimer && this.lastTimer >= 0) this.steady++;
    const jumped = now - this.jumpedAt < LOADING_MS;
    this.lastTimer = timer;
    if (this.empty.size <= EXPANSION - 0x80000000) {
      return this.say("failed", "Project64 has to give the game 8 MB: set Memory Size in its settings for this ROM");
    }
    try {
      this.out ??= this.open();
    } catch (err) {
      this.lost = MAX_LOST; // asking again won't help
      return this.say("failed", (err as Error).message);
    }
    if (this.block && !this.stillOurs(timer, jumped)) return;

    const first = this.besideTerrain();
    const ours = first ? this.findOurs(first) : null;
    if (this.linked && !ours) this.steady = 0; // gone: a new level, or a load
    this.linked = ours !== null;
    if (this.steady < STEADY) return;
    if (ours && ours.node !== this.block) {
      // Another run's, back from a savestate or left by a hard stop.
      if (!this.adopt(ours.node, timer)) this.poke(ours.prev + 8, this.u32(ours.node + 8));
      return;
    }
    const here = this.want.level === this.s16(LEVEL) && this.want.area === this.s16(AREA);
    if (!first || (!ours && (!here || this.s16(PLAY_MODE) === CHANGE_LEVEL))) {
      this.shown = 0;
      return this.say("waiting");
    }
    if (!ours && this.block && !this.roomy()) this.forget();
    if (!this.block && !(this.empty.everFinished && this.settle(now))) {
      this.searchingSince ??= now;
      if (now - this.searchingSince < SEARCH_MS) return this.say("searching");
      return this.say(
        "failed",
        this.empty.everFinished
          ? "this game has no unused memory to put the walls in"
          : "this game doesn't draw its picture the way the walls need",
      );
    }
    this.searchingSince = null;
    if (!here) {
      // The walls of where the game was a moment ago: out of sight.
      this.point(0);
      this.shown = 0;
      this.dirty = true;
      return this.say("waiting");
    }
    this.draw(timer);
    if (!ours) this.link(first);
    this.say(this.total ? "on" : "waiting");
  }

  /** Take everything out now, waiting for the game to let go of it: for when
   * the program is about to end. */
  close(): void {
    try {
      this.want = null;
      this.say("off");
      if (this.wipeAt === null) this.takeOut();
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 30 && this.wipeAt !== null; i++) {
        this.wipe();
        if (this.wipeAt !== null) Atomics.wait(sleeper, 0, 0, 10);
      }
    } catch {
      // the emulator went first
    }
    this.out?.close();
    this.out = null;
  }

  // --- the block -------------------------------------------------------------

  /** Is the block what we left it as? If not, find out why and put it right:
   * false when there's nothing more to do on this look. */
  private stillOurs(timer: number, jumped: boolean): boolean {
    const now = this.read(this.block, this.mirror.length);
    if (equal(now, this.mirror)) return true;
    const since = this.u32(TIMER); // it may have been loaded this very moment
    if (jumped || since < timer || since - timer > JUMP) {
      // A savestate. The whole of it is from one moment, so whatever the node
      // points at is what its frames are drawing.
      if (this.adopt(this.block, since)) return false;
      // Empty, but for what we may have been writing as it was loaded.
      if (now.every((w, i) => w === 0 || w === this.mirror[i])) {
        this.mirror = now;
        this.dirty = true;
        this.retiredAt = since;
        return true;
      }
    } else {
      this.lost++;
      console.warn("In-game walls: the game uses that memory after all; taking them out.");
    }
    const first = this.besideTerrain();
    const ours = first ? this.findOurs(first) : null;
    if (ours) this.poke(ours.prev + 8, this.u32(ours.node + 8));
    this.forget();
    if (this.lost >= MAX_LOST) {
      this.say("failed", "this game keeps using the memory that looked unused");
    }
    return false;
  }

  /** Take over a block of ours found in the game. */
  private adopt(block: number, timer: number): boolean {
    const budget = this.u32(block + BUDGET_AT);
    if (this.u32(block + WALLS_TAG_AT) !== WALLS_TAG || this.u32(block + VERSION_AT) !== VERSION) return false;
    if (!BUDGETS.includes(budget) || block < EXPANSION || block + blockSize(budget) > RDRAM_END) return false;
    const mirror = this.read(block, blockSize(budget) / 4);
    const list = mirror[5]; // the node's display list
    const active = [0, 1].find((i) => list === physical(this.listAt(block, budget, i) + LIST_HEAD));
    if (list !== 0) {
      if (active === undefined) return false;
      const at = (this.listAt(block, budget, active) - block) / 4;
      const words = mirror.subarray(at, at + Math.min(mirror[at + 1], listSize(budget) / 4));
      if (words.length < 2 || words[0] !== checksum(words)) return false;
    }
    [this.block, this.budget, this.mirror] = [block, budget, mirror];
    this.active = active ?? 0;
    this.retiredAt = timer; // it may have been let go this very frame
    this.dirty = true;
    this.pickedAt = null;
    return true;
  }

  private forget(): void {
    this.block = 0;
    this.shown = 0;
    this.dirty = true;
    this.pickedAt = null;
    this.retiredAt = null;
  }

  /** Is there still nothing around the block? */
  private roomy(): boolean {
    const size = this.mirror.length * 4;
    const clear = (at: number): boolean => this.read(at, MARGIN / 4).every((w) => w === 0);
    return clear(this.block - MARGIN) && clear(this.block + size);
  }

  /** Find a place for the block: from the top down, as hacks fill expansion
   * memory from the bottom. */
  private settle(now: number): boolean {
    const step = 0x1000;
    for (const budget of BUDGETS) {
      const size = blockSize(budget);
      const need = Math.ceil((size + 2 * MARGIN) / step) * step;
      let from = RDRAM_END - need;
      while (from >= EXPANSION) {
        const at = from - 0x80000000;
        // The highest page in the way decides where to look next.
        let p = at + need - step;
        while (p >= at && this.empty.emptySince(p, p + step, now - UNUSED_MS)) p -= step;
        if (p < at) {
          const block = from + MARGIN;
          const mirror = this.read(block, size / 4);
          // As of now, not as of the last whole reading.
          if (mirror.every((w) => w === 0)) {
            [this.block, this.budget, this.mirror] = [block, budget, mirror];
            this.active = 0;
            this.retiredAt = null;
            this.dirty = true;
            return true;
          }
          p = at;
        }
        from = 0x80000000 + p - need;
      }
    }
    return false;
  }

  // --- drawing ---------------------------------------------------------------

  private listAt(block: number, budget: number, i: number): number {
    return block + LISTS_AT + i * align(listSize(budget));
  }

  /** Bring the walls on screen up to date, if they need it and the spare
   * list is free. */
  private draw(timer: number): void {
    const b = this.readBytes(MARIO_POS, 12);
    const pos = [0, 4, 8].map((o) => b.readFloatBE(o));
    if (!pos.every(Number.isFinite)) return;
    const moved = (p: number[]): boolean => Math.hypot(...p.map((v, k) => v - pos[k])) > REPICK;
    const repick = this.total > this.budget && (!this.pickedAt || moved(this.pickedAt));
    if (!this.dirty && !repick) return;
    if (this.retiredAt !== null && timer >= this.retiredAt && timer - this.retiredAt < SETTLE) return;
    const quads = nearestQuads(this.want!, pos, this.budget);
    const spare = 1 - this.active;
    const at = this.listAt(this.block, this.budget, spare);
    this.put(at, listWords(at, quads));
    this.point(quads.length ? physical(at + LIST_HEAD) : 0);
    this.active = spare;
    this.retiredAt = timer;
    this.shown = quads.length;
    this.pickedAt = pos;
    this.dirty = false;
  }

  /** Have the node draw this list (0: nothing). */
  private point(list: number): void {
    if (this.mirror[5] !== list) this.put(this.block + 0x14, Uint32Array.of(list));
  }

  // --- the scene graph ---------------------------------------------------------

  /** The camera's first child: the level's scenery, in plain world space
   * (deeper nodes may be moved or switched off). */
  private besideTerrain(): number | null {
    const area = this.u32(US_GCURRENT_AREA);
    if (!inRam(area)) return null;
    const root = this.u32(area + 4);
    if (!inRam(root) || this.s16(root) !== 1) return null;
    const seen = new Set<number>();
    const walk = (first: number): number | null => {
      for (let n = first; inRam(n) && !seen.has(n) && seen.size < 200; n = this.u32(n + 8)) {
        seen.add(n);
        const child = this.u32(n + 0x10);
        if (!inRam(child)) continue;
        if ((this.s16(n) & 0xff) === 0x14) return child; // GRAPH_NODE_TYPE_CAMERA
        const found = walk(child);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(root);
  }

  /** Our node among these siblings, whichever run put it there. */
  private findOurs(first: number): { node: number; prev: number } | null {
    let prev = first;
    for (let i = 0; i < 500; i++) {
      const node = this.u32(prev + 8);
      if (node === first || !inRam(node)) return null;
      if (node >= EXPANSION && this.u32(node + WALLS_TAG_AT) === WALLS_TAG) return { node, prev };
      prev = node;
    }
    return null;
  }

  private link(first: number): void {
    const next = this.u32(first + 8);
    if (!inRam(next) || next === this.block) return;
    // GraphNodeDisplayList: active, on the transparent layer (5).
    const node = Uint32Array.of(
      0x001b0501, first, next, this.u32(first + 0x0c), 0, this.mirror[5], WALLS_TAG, VERSION, this.budget,
    );
    this.put(this.block, node);
    // The level may have gone meanwhile, or a savestate taken our node: look
    // again right before, and right after.
    const there = (): boolean => equal(this.read(this.block, node.length), node);
    if (this.u32(first + 8) !== next || this.besideTerrain() !== first || !there()) return;
    this.poke(first + 8, this.block);
    if (!there() && this.u32(first + 8) === this.block) this.poke(first + 8, next);
  }

  /** Off: out of the scene at once, wiped once no frame can be using it. */
  private takeOut(): void {
    const first = this.block || this.out ? this.besideTerrain() : null;
    for (let i = 0; first && i < 8; i++) {
      const ours = this.findOurs(first);
      if (!ours) break;
      this.poke(ours.prev + 8, this.u32(ours.node + 8));
    }
    this.wipeAt = this.u32(TIMER);
  }

  private wipe(): void {
    const timer = this.u32(TIMER);
    // A list wiped while it's being drawn would run on through empty memory.
    if (timer >= this.wipeAt! && timer - this.wipeAt! < SETTLE) return;
    this.wipeAt = null;
    if (this.block && equal(this.read(this.block, this.mirror.length), this.mirror)) {
      this.put(this.block, new Uint32Array(this.mirror.length));
    }
    this.block = 0;
    this.lastTimer = -1;
    this.shown = 0;
    this.out?.close();
    this.out = null;
  }

  // --- memory ------------------------------------------------------------------

  private readBytes(addr: number, len: number): Buffer {
    return this.mem.readBytes(addr, len);
  }
  private read(addr: number, words: number): Uint32Array {
    const b = this.readBytes(addr, words * 4);
    const out = new Uint32Array(words);
    for (let i = 0; i < words; i++) out[i] = b.readUInt32BE(i * 4);
    return out;
  }
  private u32(addr: number): number {
    return this.readBytes(addr, 4).readUInt32BE(0);
  }
  private s16(addr: number): number {
    return this.readBytes(addr, 2).readInt16BE(0);
  }
  /** Write into our block. */
  private put(addr: number, words: Uint32Array): void {
    this.out!.words(addr, words);
    this.mirror.set(words, (addr - this.block) / 4);
  }
  /** Write one word of the game's own: a link of the scene graph. */
  private poke(addr: number, word: number): void {
    (this.out ??= this.open()).words(addr, Uint32Array.of(word));
  }

  private say(state: WallsStatus["state"], detail = ""): void {
    this.state = state;
    this.detail = detail;
  }
}

const physical = (addr: number): number => addr & 0x1fffffff;
const equal = (a: Uint32Array, b: Uint32Array): boolean => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
