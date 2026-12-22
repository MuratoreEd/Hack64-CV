// EXPERIMENT, not part of the tool: draw a wall INSIDE the game.
//
//   npx tsx scripts/wallInGame.ts [--seconds=60] [--dry]
//
// Puts one translucent box a little in front of Mario, drawn by the game
// itself, and takes it away again on exit (Ctrl+C). Everything else in this
// project only reads the game's memory; this writes to it. Use a copy of your
// save if you care about it.
//
// How: a display list, its vertices and one graph node go into a block of
// expansion memory nothing uses. Then a single 32-bit write links the node
// into the level's scene graph, after a terrain node, and the game draws it
// like any other piece of the level, with its own camera and depth. Unlinking
// is one write too.

import koffi from "koffi";
import { ProcessMemory, findProject64Pid, setFineTimers } from "../src/win32.js";
import { discoverRdram, type Rdram } from "../src/rdram.js";

const TIMER = 0x8032d5d4;
const CURRENT_AREA = 0x8032ddcc;
const PLAY_MODE = 0x8033b238;
const CHANGE_LEVEL = 4;
const MARIO_POS = 0x8033b1ac;
const MARIO_YAW = 0x8033b19e; // faceAngle[1]

const EXPANSION = 0x80400000;
const RDRAM_END = 0x80800000;
/** Everything the box needs, and the empty space wanted around it: a buffer
 * something fills now and then is rarely this empty right to its edges. */
const BLOCK = 0x200;
const MARGIN = 0x4000;
const WATCH_MS = 4000;

const NODE = 0x00;
const LIST = 0x20;
const VERTS = 0x100;

const hex = (n: number): string => (n >>> 0).toString(16);
const inRam = (a: number): boolean => a >= 0x80000000 && a < RDRAM_END;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Writes to the emulator's RDRAM, whole 32-bit words only: that is how it
 * is stored, so a word lands in one piece. */
class Writer {
  private readonly handle: bigint;
  private readonly poke: koffi.KoffiFunction;
  constructor(pid: number, private readonly rd: Rdram) {
    const k = koffi.load("kernel32.dll");
    this.poke = k.func(
      "bool WriteProcessMemory(uint64 h, uint64 addr, const void *buf, size_t n, void *done)",
    );
    const open = k.func("uint64 OpenProcess(uint32 access, bool inherit, uint32 pid)");
    this.handle = BigInt(open(0x0008 | 0x0020, false, pid)); // VM_OPERATION | VM_WRITE
    if (this.handle === 0n) throw new Error("Project64 can't be opened for writing");
  }
  words(addr: number, values: readonly number[]): void {
    const buf = Buffer.alloc(values.length * 4);
    values.forEach((v, i) =>
      this.rd.order === "dword" ? buf.writeUInt32LE(v >>> 0, i * 4) : buf.writeUInt32BE(v >>> 0, i * 4),
    );
    if (!this.poke(this.handle, this.rd.base + BigInt(addr & 0x1fffffff), buf, buf.length, null)) {
      throw new Error(`write failed at ${hex(addr)}`);
    }
  }
}

/** A zeroed block of expansion memory that stays zero while the game runs.
 * From the top down: hacks fill it from the bottom. */
async function findUnusedBlock(rd: Rdram): Promise<number | null> {
  const size = RDRAM_END - EXPANSION;
  const used = new Uint8Array(size / 0x100);
  const look = (): void => {
    const b = rd.readBytes(EXPANSION, size);
    const w = new Uint32Array(b.buffer, b.byteOffset, size / 4);
    for (let i = 0; i < w.length; i++) if (w[i] !== 0) used[i >> 6] = 1;
  };
  for (const end = Date.now() + WATCH_MS; Date.now() < end; await sleep(100)) look();
  const need = (BLOCK + 2 * MARGIN) / 0x100;
  let run = 0;
  for (let i = used.length - 1; i >= 0; i--) {
    run = used[i] ? 0 : run + 1;
    if (run === need) return EXPANSION + i * 0x100 + MARGIN;
  }
  return null;
}

/** The first plain display-list node of the level: ours goes after it. */
function findTerrainNode(rd: Rdram): number | null {
  const area = rd.u32(CURRENT_AREA);
  if (!inRam(area)) return null;
  const root = rd.u32(area + 4);
  if (!inRam(root) || rd.s16(root) !== 1) return null;
  const seen = new Set<number>();
  const walk = (first: number): number | null => {
    for (let n = first; inRam(n) && !seen.has(n) && seen.size < 5000; n = rd.u32(n + 8)) {
      seen.add(n);
      if (rd.s16(n) === 0x1b) return n;
      const child = rd.u32(n + 0x10);
      const found = inRam(child) && rd.s16(n) !== 0x18 ? walk(child) : null;
      if (found !== null) return found;
    }
    return null;
  };
  return walk(root);
}

/** The node, list and vertices of a box, as words for a block at `at`. */
export function boxWords(
  at: number,
  prev: { addr: number; next: number; parent: number },
  center: readonly number[],
  half: readonly number[],
  rgba: number,
): number[] {
  const words = new Array<number>(BLOCK / 4).fill(0);
  const put = (offset: number, ...w: number[]): void => w.forEach((v, i) => (words[offset / 4 + i] = v >>> 0));
  const physical = at & 0x1fffffff;
  // GraphNodeDisplayList: active, on the transparent layer (5).
  put(NODE, 0x001b0501, prev.addr, prev.next, prev.parent, 0, physical + LIST);
  const tri = (a: number, b: number, c: number): number[] => [
    0xbf000000, (a * 10 << 16) | (b * 10 << 8) | (c * 10),
  ];
  const quad = (a: number, b: number, c: number, d: number): number[] => [...tri(a, b, c), ...tri(a, c, d)];
  put(
    LIST,
    0xe7000000, 0, // pipe sync
    0xb6000000, 0x00022000, // no lighting, both sides
    0xfcffffff, 0xfffe793c, // colour: the vertices' own
    0x04700080, physical + VERTS, // eight corners
    ...quad(0, 1, 3, 2), ...quad(4, 5, 7, 6), ...quad(0, 1, 5, 4),
    ...quad(2, 3, 7, 6), ...quad(0, 2, 6, 4), ...quad(1, 3, 7, 5),
    0xe7000000, 0,
    0xb7000000, 0x00022000, // as it was
    0xb8000000, 0,
  );
  for (let i = 0; i < 8; i++) {
    const [x, y, z] = [i & 1, (i >> 1) & 1, i >> 2].map((s, k) => Math.round(center[k] + (s ? half[k] : -half[k])));
    put(VERTS + i * 16, (x << 16) | (y & 0xffff), (z << 16), 0, rgba);
  }
  return words;
}

async function main(): Promise<void> {
  const arg = (name: string): string | undefined =>
    process.argv.find((a) => a.startsWith(`--${name}`))?.split("=")[1];
  const seconds = Number(arg("seconds") ?? 60);
  const dry = process.argv.includes("--dry");

  const pid = arg("pid") ? Number(arg("pid")) : findProject64Pid();
  if (pid === null) throw new Error("Project64 isn't running");
  const rd = discoverRdram(new ProcessMemory(pid));
  if (!rd) throw new Error("no level loaded in Project64");
  setFineTimers(true);

  try {
    rd.readBytes(EXPANSION, RDRAM_END - EXPANSION);
  } catch {
    throw new Error("the game has no expansion memory (set Memory Size to 8 MB)");
  }
  console.log("looking for unused memory...");
  const block = await findUnusedBlock(rd);
  if (block === null) throw new Error("no unused block of memory: nothing was written");
  console.log(`unused block at ${hex(block)}`);
  if (dry) return;

  const out = new Writer(pid, rd);
  let after = 0; // the node ours is linked behind, 0: not linked
  let written: number[] = [];

  const linked = (): boolean => after !== 0 && rd.s16(after) === 0x1b && rd.u32(after + 8) === block;
  const intact = (): boolean =>
    written.length > 0 && written.every((w, i) => i === 2 || rd.u32(block + i * 4) === w);

  /** The game is between two frames right after its timer moves... long
   * enough for a few words. */
  const betweenFrames = async (): Promise<void> => {
    const t = rd.u32(TIMER);
    for (const end = Date.now() + 200; rd.u32(TIMER) === t && Date.now() < end; ) await sleep(1);
  };

  const link = async (): Promise<boolean> => {
    if (rd.s16(PLAY_MODE) === CHANGE_LEVEL) return false; // about to be torn down
    const node = findTerrainNode(rd);
    if (node === null || node === block) return false;
    const next = rd.u32(node + 8);
    if (next === block) {
      // A savestate made with the box in brought it back.
      after = node;
      written = Array.from({ length: BLOCK / 4 }, (_, i) => rd.u32(block + i * 4));
      console.log("the box was already there (from a savestate)");
      return true;
    }
    if (!rd.readBytes(block, BLOCK).every((b) => b === 0) && !intact()) {
      throw new Error("something else is using the block now: stopping");
    }
    const pos = [0, 4, 8].map((o) => rd.f32(MARIO_POS + o));
    const yaw = (rd.s16(MARIO_YAW) / 0x8000) * Math.PI;
    const center = [pos[0] + 400 * Math.sin(yaw), pos[1] + 150, pos[2] + 400 * Math.cos(yaw)];
    if (!center.every((v) => Math.abs(v) < 32000)) return false;
    written = boxWords(block, { addr: node, next, parent: rd.u32(node + 0x0c) }, center, [100, 150, 100], 0xff3070a0);
    out.words(block, written);
    await betweenFrames();
    if (rd.u32(node + 8) !== next || rd.s16(node) !== 0x1b) return false; // changed meanwhile
    out.words(node + 8, [block]);
    after = node;
    console.log(`box at ${center.map(Math.round).join(", ")}, behind node ${hex(node)}`);
    return true;
  };

  const unlink = async (): Promise<void> => {
    if (linked()) {
      await betweenFrames();
      out.words(after + 8, [rd.u32(block + 8)]);
      // The frame being drawn may still point at it: give it two to finish.
      await sleep(100);
    }
    if (intact()) out.words(block, new Array<number>(BLOCK / 4).fill(0));
    after = 0;
  };

  let stop = false;
  process.on("SIGINT", () => (stop = true));
  let frames = rd.u32(TIMER);
  let since = Date.now();
  const end = since + seconds * 1000;
  try {
    while (!stop && Date.now() < end) {
      if (!linked()) {
        if (after !== 0) console.log("level gone: the box went with it");
        after = 0;
        await link();
      } else if (!intact()) {
        throw new Error("the block was overwritten while linked");
      }
      if (Date.now() - since >= 5000) {
        const now = rd.u32(TIMER);
        console.log(`${(((now - frames) * 1000) / (Date.now() - since)).toFixed(1)} frames a second`);
        frames = now;
        since = Date.now();
      }
      await sleep(50);
    }
  } finally {
    await unlink();
    setFineTimers(false);
    console.log(linked() ? "STILL LINKED" : "removed");
  }
}

if (/wallInGame/.test(process.argv[1] ?? "")) {
  main().then(
    () => process.exit(0),
    (err: Error) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
