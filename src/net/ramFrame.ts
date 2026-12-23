// The live stream's one bulk message: what changed in the game's memory since
// the viewer last heard, page by page, as binary.
//
// Every message describes RDRAM at a single moment (the bridge reads it whole
// between two frames of the game, see bridge/src/frameWatch.ts), so the
// surface pool, Mario, the objects and the display lists the viewer reads out
// of it all belong to the same frame. Shared by both ends; no Node, no DOM.
//
// Layout, big-endian:
//   u32 magic, u32 seq, u32 gameFrame, u32 ramSize, u32 flags, u32 pageCount
//   u16 page number * pageCount (padded to 4 bytes)
//   pageCount * PAGE bytes, canonical big-endian memory

export const PAGE = 0x1000;
const MAGIC = 0x49575652; // "IWVR"
const HEADER = 24;
const FLAG_FULL = 1;
const FLAG_COHERENT = 2;

export interface RamFrameInfo {
  /** The sender's change counter: what an acknowledgement names. */
  seq: number;
  /** gGlobalTimer. */
  gameFrame: number;
  ramSize: number;
  /** Everything the pages don't mention is zero, not "as before". */
  full: boolean;
  /** Taken while the game had a finished frame in hand and touched nothing;
   * false = the best that could be had (a level loading, an engine whose
   * frame loop isn't recognised). */
  coherent: boolean;
}

export interface RamFrame extends RamFrameInfo {
  pages: Uint16Array;
  /** pages.length * PAGE bytes, in `pages` order. */
  data: Uint8Array;
}

const dataStart = (pages: number): number => HEADER + ((pages * 2 + 3) & ~3);

/** Lay out a message for `pages`; `fill(page, into)` writes each one. */
export function encodeRamFrame(
  info: RamFrameInfo,
  pages: ArrayLike<number>,
  fill: (page: number, into: Uint8Array) => void,
): Uint8Array {
  const at = dataStart(pages.length);
  const out = new Uint8Array(at + pages.length * PAGE);
  const v = new DataView(out.buffer);
  v.setUint32(0, MAGIC);
  v.setUint32(4, info.seq);
  v.setUint32(8, info.gameFrame);
  v.setUint32(12, info.ramSize);
  v.setUint32(16, (info.full ? FLAG_FULL : 0) | (info.coherent ? FLAG_COHERENT : 0));
  v.setUint32(20, pages.length);
  for (let i = 0; i < pages.length; i++) {
    v.setUint16(HEADER + i * 2, pages[i]);
    fill(pages[i], out.subarray(at + i * PAGE, at + (i + 1) * PAGE));
  }
  return out;
}

/** Read a message, or null when it isn't a well-formed one. */
export function decodeRamFrame(buffer: ArrayBuffer): RamFrame | null {
  if (buffer.byteLength < HEADER) return null;
  const v = new DataView(buffer);
  if (v.getUint32(0) !== MAGIC) return null;
  const ramSize = v.getUint32(12);
  const n = v.getUint32(20);
  if (ramSize === 0 || ramSize > 0x800000 || ramSize % PAGE !== 0) return null;
  if (n > ramSize / PAGE || buffer.byteLength !== dataStart(n) + n * PAGE) return null;
  const pages = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    pages[i] = v.getUint16(HEADER + i * 2);
    if (pages[i] >= ramSize / PAGE) return null;
  }
  const flags = v.getUint32(16);
  return {
    seq: v.getUint32(4),
    gameFrame: v.getUint32(8),
    ramSize,
    full: (flags & FLAG_FULL) !== 0,
    coherent: (flags & FLAG_COHERENT) !== 0,
    pages,
    data: new Uint8Array(buffer, dataStart(n)),
  };
}

/** The viewer's copy of the game's memory, kept current by RamFrames. */
export class RamMirror {
  bytes = new Uint8Array(0);
  gameFrame = 0;
  coherent = false;
  /** Per page: whether the last frame brought it. */
  private touched = new Uint8Array(0);

  /** False when the frame can't be applied (a partial one before any full
   * one): nothing changed. */
  apply(f: RamFrame): boolean {
    const resized = f.ramSize !== this.bytes.length;
    if (resized && !f.full) return false;
    if (resized) {
      this.bytes = new Uint8Array(f.ramSize);
      this.touched = new Uint8Array(f.ramSize / PAGE);
    } else if (f.full) this.bytes.fill(0);
    this.touched.fill(f.full ? 1 : 0);
    for (let i = 0; i < f.pages.length; i++) {
      this.bytes.set(f.data.subarray(i * PAGE, (i + 1) * PAGE), f.pages[i] * PAGE);
      this.touched[f.pages[i]] = 1;
    }
    this.gameFrame = f.gameFrame;
    this.coherent = f.coherent;
    return true;
  }

  /** Whether the last frame brought anything in [addr, addr + len). */
  changed(addr: number, len: number): boolean {
    if (len <= 0) return false;
    const start = (addr & 0x1fffffff) >>> 0;
    const last = Math.min(this.touched.length - 1, Math.floor((start + len - 1) / PAGE));
    for (let p = Math.floor(start / PAGE); p <= last; p++) if (this.touched[p]) return true;
    return false;
  }
}
